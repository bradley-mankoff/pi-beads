/**
 * bd-capture: keeps a pi session's lasting lessons in its repo's Beads memory
 * (`bd remember`), so they outlive the session (fac-60v.20.19). A Project Manager's
 * memory is Beads only (the Human, 2026-10-22), and until now whatever a session
 * learned but did not write down was lost when its pane closed.
 *
 * When the session ends (quit, a signal from a closed pane, /new, /resume) and before
 * compaction summarises older messages away, it renders the not-yet-captured part of
 * the conversation (user and assistant text, and tool errors) and stores it, readable
 * by the person only, in bd-capture-waiting/ in pi's agent folder, with one JSON
 * record beside it: the session's folder, the project's main folder, why it was
 * captured and when. Only once the conversation is stored is that part of the
 * session marked as captured; when storing fails, nothing is marked, so the next
 * capture takes that part again. It then launches the runner
 * (runner/bd-capture-runner.mjs) detached, and at every session start launches it
 * again, in any folder, so a conversation whose lessons could not be saved is
 * tried again when a later session opens. The runner alone starts model runs and
 * removes kept conversations: Muse Ember 1.1 at high on OpenCode Go first, then
 * the same model through the person's own Muse sign-in, loading the Muse add-on
 * from pi's agent folder and passing no training setting of its own, so the add-on
 * uses the one saved in the person's Muse settings. A run that exits 0 has saved;
 * anything else has failed, and the conversation stays kept, its failure recorded,
 * until a run saves it. Each run happens in the background and its output goes to
 * bd-capture.log in pi's agent folder for review; the session never waits for it.
 * Outside a Beads repo it does nothing, and where neither an OpenCode Go sign-in
 * nor the Muse add-on is present it stores nothing and starts nothing, so
 * conversations cannot pile up that nothing can read.
 *
 * Once the repo holds more than 15 memories, the same run also merges duplicates,
 * rewrites superseded entries and forgets stale ones (an idea taken from OpenClaw's
 * "dreaming"), listing each change with its reason and old text in the log so any of it
 * can be restored. Judging what is worth keeping is left to the model; deduplication
 * too, since it reads `bd memories` first.
 */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { hasAnyCaptureModel, waitingDir } from "../bd-capture-shared.mjs";
import type { WaitingRecord } from "../bd-capture-shared.mjs";

// The models that read a conversation, in the order they are tried: Muse Ember 1.1
// at high on OpenCode Go first, then the same model through the person's Muse
// sign-in. These names stay in this file, because the Factory's privacy page links here.
const MODELS = ["opencode-go/muse-ember-1.1:high", "muse-sdk/muse-ember-1.1:high"];

// Below this much conversation there is nothing a model run could find.
const MIN_CHARS = 1500;

// Long sessions keep their end, where the conclusions usually are.
const MAX_CHARS = 150_000;

// Session messages through pi's own types: a session message entry's message is pi's
// AgentMessage, and the transcript below is its user, assistant and tool-result members.
type AgentMessage = SessionMessageEntry["message"];

type TranscriptMessage = Extract<AgentMessage, { role: "user" | "assistant" | "toolResult" }>;

const textOf = (content: TranscriptMessage["content"]): string => {
	if (!Array.isArray(content)) {return content;}

	return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
};

const render = (messages: Array<AgentMessage>): string => {
	const parts: Array<string> = [];

	for (const m of messages) {
		if (m.role !== "user" && m.role !== "assistant" && m.role !== "toolResult") {continue;}

		const text = textOf(m.content).trim();

		if (!text) {continue;}

		if (m.role === "user") {parts.push(`USER: ${text}`);}
		else if (m.role === "assistant") {parts.push(`ASSISTANT: ${text}`);}
		else if (m.role === "toolResult" && m.isError) {parts.push(`TOOL ERROR (${m.toolName}): ${text.slice(0, 800)}`);}
	}

	const all = parts.join("\n\n");

	return all.length > MAX_CHARS ? all.slice(-MAX_CHARS) : all;
};

// The project's main folder: the parent of the first line of `bd where`, which
// names the repo's .beads folder. Null outside a Beads repo.
const beadsMainFolder = (cwd: string): Promise<string | null> =>
	new Promise((resolve) => {
		execFile("bd", ["where"], { cwd, timeout: 3000 }, (err, stdout) => {
			if (err) {
				resolve(null);

				return;
			}

			const firstLine = stdout.split("\n")[0]?.trim() ?? "";

			resolve(firstLine ? dirname(firstLine) : null);
		});
	});

const captureLogPath = (): string => join(getAgentDir(), "bd-capture.log");

const appendToCaptureLog = (text: string): void => {
	try {
		appendFileSync(captureLogPath(), text);
	} catch {
		// The log itself cannot be written (a full disk, say): drop the line
		// silently rather than log to the console and draw over pi's screen.
	}
};

const noteCaptureFailure = (cwd: string, why: string, message: string): void => {
	const clean = message.replaceAll(/\s*\n\s*/g, " ");

	appendToCaptureLog(`\n== ${new Date().toISOString()} ${cwd} (${why}) capture failed: ${clean}\n`);
};

const removeFolderQuietly = (folder: string): void => {
	try {
		rmSync(folder, { force: true, recursive: true });
	} catch {
		// Removing a half-stored conversation is best effort.
	}
};

// Stores one conversation and its record under bd-capture-waiting/, readable by
// the person only, ready for the runner. The folder appears whole (written in a
// staging folder, then renamed), so the runner never sees a half-stored
// conversation. True only once the kept folder stands complete.
const storeConversation = (cwd: string, mainFolder: string, why: string, transcript: string): boolean => {
	const root = waitingDir(getAgentDir());
	const id = randomUUID();
	const staging = join(root, `.staging-${id}`);
	const capturedAt = new Date().toISOString();

	const record: WaitingRecord = {
		capturedAt,
		firstFailureAt: null,
		lastError: null,
		lastTriedAt: null,
		projectFolder: mainFolder,
		sessionFolder: cwd,
		why,
	};

	try {
		mkdirSync(root, { mode: 0o700, recursive: true });
		chmodSync(root, 0o700);
		mkdirSync(staging, { mode: 0o700, recursive: true });
		chmodSync(staging, 0o700);
		writeFileSync(join(staging, "conversation.md"), transcript, { mode: 0o600 });
		writeFileSync(join(staging, "record.json"), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
		appendFileSync(captureLogPath(), `\n== ${capturedAt} ${cwd} (${why}, ${transcript.length} chars)\n`);
		renameSync(staging, join(root, id));

		return true;
	} catch (error) {
		removeFolderQuietly(staging);
		noteCaptureFailure(cwd, why, error instanceof Error ? error.message : String(error));

		return false;
	}
};

// Starts the runner detached: the same node that runs this session, on the
// runner program beside this package. The model list goes with it, so the
// ordered names stay in this file alone. A failure to start is logged; the
// stored conversation waits for the next launch either way.
const launchRunner = (cwd: string, why: string): void => {
	const failToStart = (message: string): void => {
		const clean = message.replaceAll(/\s*\n\s*/g, " ");

		appendToCaptureLog(`\n== ${new Date().toISOString()} ${cwd} (${why}) runner failed to start: ${clean}\n`);
	};

	try {
		const runnerPath = fileURLToPath(new URL("../runner/bd-capture-runner.mjs", import.meta.url));

		const child = spawn(
			process.execPath,
			[runnerPath, "--agent-dir", getAgentDir(), "--models", JSON.stringify(MODELS), "--pi-node", process.execPath, "--pi-entry", process.argv[1]],
			{ detached: true, stdio: "ignore" },
		);

		child.on("error", (error) => {
			failToStart(error.message);
		});
		child.unref();
	} catch (error) {
		failToStart(error instanceof Error ? error.message : String(error));
	}
};

// What a caller needs to know about a capture: the conversation was stored for
// the runner, there was too little to capture, or nothing was stored. The
// caller decides the marker from this alone and never re-derives the tests.
type CaptureOutcome = "failed" | "stored" | "tooShort";

const capture = async (cwd: string, messages: Array<AgentMessage>, why: string): Promise<CaptureOutcome> => {
	const mainFolder = await beadsMainFolder(cwd);

	if (mainFolder === null) {return "failed";}

	const transcript = render(messages);

	if (transcript.length < MIN_CHARS) {return "tooShort";}

	if (!hasAnyCaptureModel(getAgentDir())) {return "failed";}

	if (!storeConversation(cwd, mainFolder, why, transcript)) {return "failed";}

	launchRunner(cwd, why);

	return "stored";
};

// The capture marker's data holds the id of the last captured entry.
const hasThroughId = (data: unknown): data is { through: string } => {
	if (data === null || typeof data !== "object") {return false;}

	if (!("through" in data)) {return false;}

	return typeof data.through === "string";
};

// The branch after the last capture marker, so nothing is saved twice.
const uncaptured = (branch: Array<SessionEntry>): Array<AgentMessage> => {
	let start = 0;
	branch.forEach((e, i) => {
		if (e.type !== "custom" || e.customType !== "bd-capture") {return;}

		const marker = hasThroughId(e.data) ? e.data : undefined;
		const through = branch.findIndex((k) => k.id === marker?.through);
		start = Math.max(start, through >= 0 ? through + 1 : i + 1);
	});

	return branch.slice(start).flatMap((e) => (e.type === "message" ? [e.message] : []));
};

export default function bdCapture(pi: ExtensionAPI): void {
	// A later session opening in any folder is the retry: launch the runner so
	// conversations a failed run left waiting are tried again.
	pi.on("session_start", async (_event, ctx) => {
		if (hasAnyCaptureModel(getAgentDir())) {launchRunner(ctx.cwd, "session start");}
	});
	pi.on("session_before_compact", async (event, ctx) => {
		const outcome = await capture(ctx.cwd, event.preparation.messagesToSummarize, "before compaction");
		const branch = ctx.sessionManager.getBranch();
		const kept = branch.findIndex((e) => e.id === event.preparation.firstKeptEntryId);

		// A capture that stored nothing appends no marker, so the next capture
		// (at shutdown) retries the same messages instead of skipping them.
		if (kept > 0 && (outcome === "stored" || outcome === "tooShort")) {pi.appendEntry("bd-capture", { through: branch[kept - 1].id });}
	});
	pi.on("session_shutdown", async (event, ctx) => {
		if (event.reason === "reload") {return;}

		await capture(ctx.cwd, uncaptured(ctx.sessionManager.getBranch()), `session end: ${event.reason}`);
	});
}
