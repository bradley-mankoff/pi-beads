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
 * record beside it: the session's folder, the project's main folder, the Beads
 * store `bd where` named, the BEADS_* and BD_* settings that session had (never a
 * password), why it was captured and when. Only once the
 * conversation is stored is that part of the session marked as captured;
 * when storing fails, nothing is marked, so the next
 * capture takes that part again. It then launches the runner
 * (runner/bd-capture-runner.mjs) detached, and at every session start launches it
 * again, in any folder, so a conversation whose lessons could not be saved is
 * tried again when a later session opens. The runner alone starts model runs and
 * removes kept conversations: Muse Ember 1.1 at high on OpenCode Go first, then
 * the same model through the person's own Muse sign-in, loading the Muse add-on
 * from pi's agent folder and passing no training setting of its own, so the add-on
 * uses the one saved in the person's Muse settings. Before each model
 * run, the runner proves that store opens with `bd memories` and is the
 * store `bd where` resolves, in the folder and settings the run would use
 * (a password the launching session exported is passed on to the check and
 * the run, is never recorded, and is redacted from the run's output); a
 * failed check is a failed try, with bd's own message recorded when a bd
 * command fails, or the runner's own sentence naming the resolved and
 * captured stores when `bd where` succeeds but resolves another store or
 * none, and that model run not started. A run that exits 0 has saved;
 * anything else has failed, and the conversation stays kept, its failure recorded,
 * until a run saves it. Each run happens in the background and its output goes to
 * bd-capture.log in pi's agent folder for review; the session never waits for it.
 * Outside a Beads repo it does nothing, and where neither an OpenCode Go sign-in
 * nor the Muse add-on is present it stores nothing and starts nothing, so
 * conversations cannot pile up that nothing can read.
 *
 * At a session's first prompt, in any folder, it also warns when a kept
 * conversation's first failed try is more than a day old: one hidden message
 * naming since when the failures began, how many conversations have waited that
 * long, the last error recorded and the log's path, asking the agent to pass it
 * to the agent that looks after this add-on and to tell the person only when the
 * repair needs him, such as signing in again. At most one agent a day is told
 * for each agent folder, claimed in bd-capture-warned-at there, so of dozens of
 * panes opening in a day only the first hears of it. A conversation merely
 * queued, however long, never counts, and where neither model can be reached
 * nothing warns.
 *
 * Once the repo holds more than 15 memories, the same run also merges duplicates,
 * rewrites superseded entries and forgets stale ones (an idea taken from OpenClaw's
 * "dreaming"), listing each change with its reason and old text in the log so any of it
 * can be restored. Judging what is worth keeping is left to the model; deduplication
 * too, since it reads `bd memories` first.
 */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { captureBeadsEnv, hasAnyCaptureModel, loadKeptConversations, waitingDir } from "../bd-capture-shared.mjs";
import type { WaitingRecord } from "../bd-capture-shared.mjs";

// The models that read a conversation, in the order they are tried: Muse Ember 1.1
// at high on OpenCode Go first, then the same model through the person's Muse
// sign-in. These names stay in this file, because the Factory's privacy page links here.
const MODELS = ["opencode-go/muse-ember-1.1:high", "muse-sdk/muse-ember-1.1:high"];

// Below this much conversation there is nothing a model run could find.
const MIN_CHARS = 1500;

// Long sessions keep their end, where the conclusions usually are.
const MAX_CHARS = 150_000;

// A kept conversation counts towards the warning only once its first failed
// try is older than this; one merely queued, however long, never counts.
const STALE_FAILURE_MS = 24 * 60 * 60 * 1000;

// At most one agent is told in this long for each agent folder, however many
// sessions open in that time.
const WARNING_EVERY_MS = 24 * 60 * 60 * 1000;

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

// Where a session's lessons belong: the Beads store the first line of
// `bd where` names, which may come from a BEADS_DIR the session exported
// rather than a .beads folder in its tree, and the project's main folder,
// that store's parent. Null outside a Beads repo. The store, and the
// BEADS_* and BD_* settings that produced it, are recorded with the conversation,
// so a later runner (whose own settings may name another project, or none)
// still saves in the right memories.
const beadsLocation = (cwd: string): Promise<{ beadsDir: string; mainFolder: string } | null> =>
	new Promise((resolve) => {
		execFile("bd", ["where"], { cwd, timeout: 3000 }, (err, stdout) => {
			if (err) {
				resolve(null);

				return;
			}

			const firstLine = stdout.split("\n")[0]?.trim() ?? "";

			resolve(firstLine ? { beadsDir: firstLine, mainFolder: dirname(firstLine) } : null);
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

const removeQuietly = (path: string): void => {
	try {
		rmSync(path, { force: true, recursive: true });
	} catch {
		// Removing a half-stored conversation or a claim file is best effort.
	}
};

// Stores one conversation and its record under bd-capture-waiting/, readable by
// the person only, ready for the runner. The folder appears whole (written in a
// staging folder, then renamed), so the runner never sees a half-stored
// conversation. True only once the kept folder stands complete.
const storeConversation = (
	cwd: string,
	mainFolder: string,
	beadsDir: string,
	beadsEnv: Record<string, string>,
	why: string,
	transcript: string,
): boolean => {
	const root = waitingDir(getAgentDir());
	const id = randomUUID();
	const staging = join(root, `.staging-${id}`);
	const capturedAt = new Date().toISOString();

	const record: WaitingRecord = {
		beadsDir,
		beadsEnv,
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
		removeQuietly(staging);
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

// The waiting conversations whose first failed try is more than a day old:
// the ones the daily warning counts. A conversation merely queued, however
// long, never counts, because it has not failed yet; one whose record cannot
// be read does not count either (the runner names it in the log). What counts
// as a kept conversation is the shared reading's one answer, in
// bd-capture-shared.mjs, so the warning and the runner never disagree.
const staleFailures = (agentDir: string, nowMs: number): Array<WaitingRecord> =>
	loadKeptConversations(agentDir).kept.flatMap(({ record }) => {
		if (record.firstFailureAt === null) {return [];}

		const firstFailureMs = Date.parse(record.firstFailureAt);

		return Number.isNaN(firstFailureMs) || nowMs - firstFailureMs <= STALE_FAILURE_MS ? [] : [record];
	});

const warningMarkerPath = (agentDir: string): string => join(agentDir, "bd-capture-warned-at");

const readWarningMarker = (markerPath: string): string | null => {
	try {
		return readFileSync(markerPath, "utf8").trim();
	} catch {
		return null;
	}
};

// Claims the once-a-day warning slot for this agent folder, so of two sessions
// starting at once only one agent is told. The claim is the marker file itself,
// linked into place from a private temporary file holding the time: link
// creates it atomically or not at all, as the runner's lock does. A marker
// older than the interval is taken over by renaming it aside first, and put
// back if it turns out to be a newer claim than the one read.
const claimWarning = (agentDir: string, nowMs: number): boolean => {
	const markerPath = warningMarkerPath(agentDir);
	const temporary = `${markerPath}.tmp-${process.pid}-${randomUUID()}`;
	const stalePath = `${markerPath}.stale-${process.pid}-${randomUUID()}`;

	try {
		writeFileSync(temporary, `${new Date(nowMs).toISOString()}\n`, { mode: 0o600 });
	} catch {
		// The claim cannot be written (a full disk, say): no warning is sent
		// rather than warn twice.
		return false;
	}

	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			linkSync(temporary, markerPath);
			removeQuietly(temporary);

			return true;
		} catch {
			// The marker is taken, or cannot be written: the marker decides.
		}

		const owner = readWarningMarker(markerPath);
		const ownerMs = owner === null ? Number.NaN : Date.parse(owner);

		if (!Number.isNaN(ownerMs) && nowMs - ownerMs < WARNING_EVERY_MS) {
			removeQuietly(temporary);

			return false;
		}

		try {
			renameSync(markerPath, stalePath);
		} catch {
			continue;
		}

		if (readWarningMarker(stalePath) !== owner) {
			try {
				linkSync(stalePath, markerPath);
			} catch {
				// The slot is taken again already; that holder decides next.
			}

			removeQuietly(stalePath);

			continue;
		}

		try {
			linkSync(temporary, markerPath);
			removeQuietly(temporary);
			removeQuietly(stalePath);

			return true;
		} catch {
			removeQuietly(stalePath);
		}
	}

	removeQuietly(temporary);

	return false;
};

// The hidden warning a session's first prompt carries when lessons have been
// failing for a full day, or undefined while nothing has waited that long (or
// an agent was already told today). It names since when they have been failing,
// how many conversations have waited a full day, the last error recorded for
// one of them and the log's path, and asks the agent to pass it on.
const dailyWarning = (): string | undefined => {
	const agentDir = getAgentDir();

	if (!hasAnyCaptureModel(agentDir)) {return undefined;}

	const nowMs = Date.now();
	const stale = staleFailures(agentDir, nowMs);

	if (stale.length === 0) {return undefined;}

	if (!claimWarning(agentDir, nowMs)) {return undefined;}

	const since =
		stale
			.flatMap((record) => (record.firstFailureAt === null ? [] : [record.firstFailureAt]))
			.sort()[0] ?? "";

	let lastError: string | null = null;
	let newestTriedAt = "";

	for (const record of stale) {
		if (record.lastError === null) {continue;}

		const triedAt = record.lastTriedAt ?? "";

		if (lastError === null || triedAt >= newestTriedAt) {
			lastError = record.lastError;
			newestTriedAt = triedAt;
		}
	}

	const waiting = stale.length === 1 ? "1 conversation has waited more than a day" : `${stale.length} conversations have waited more than a day`;
	const errorText = lastError === null ? "none was recorded" : lastError.replaceAll(/\s*\n\s*/g, " ");

	return `Saving lessons with bd-capture has been failing: ${waiting}, and the first failure was at ${since}. The last error recorded is: ${errorText}. The log is at ${captureLogPath()}. Please pass this on to the agent that looks after the pi-beads add-on, so the saving can be repaired. Tell the person only when the repair needs him, such as signing in again.`;
};

// What a caller needs to know about a capture: the conversation was stored for
// the runner, there was too little to capture, or nothing was stored. The
// caller decides the marker from this alone and never re-derives the tests.
type CaptureOutcome = "failed" | "stored" | "tooShort";

const capture = async (cwd: string, messages: Array<AgentMessage>, why: string): Promise<CaptureOutcome> => {
	const location = await beadsLocation(cwd);

	if (location === null) {return "failed";}

	const transcript = render(messages);

	if (transcript.length < MIN_CHARS) {return "tooShort";}

	if (!hasAnyCaptureModel(getAgentDir())) {return "failed";}

	if (!storeConversation(cwd, location.mainFolder, location.beadsDir, captureBeadsEnv(process.env), why, transcript)) {return "failed";}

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
	// At the session's first prompt, in any folder, warn once a day when a kept
	// conversation's first failure is more than a day old, as bd-prime warns
	// with the workflow text: a hidden message the agent passes on.
	let warningChecked = false;

	pi.on("before_agent_start", async (event, _ctx) => {
		if (warningChecked || event.messageType !== "user") {return;}

		warningChecked = true;

		const warning = dailyWarning();

		if (warning) {return { message: { content: warning, customType: "bd-capture-warning", display: false } };}
	});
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
