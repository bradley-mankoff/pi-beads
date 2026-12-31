/**
 * bd-capture: keeps a pi session's lasting lessons in its repo's Beads memory
 * (`bd remember`), so they outlive the session (fac-60v.20.19). A Project Manager's
 * memory is Beads only (the Human, 2026-10-22), and until now whatever a session
 * learned but did not write down was lost when its pane closed.
 *
 * When the session ends (quit, a signal from a closed pane, /new, /resume) and before
 * compaction summarises older messages away, it writes the not-yet-captured part of
 * the conversation (user and assistant text, and tool errors) to a temporary folder and
 * starts a detached pi run on Muse Ember 1.1 at high on OpenCode Go that saves only
 * lasting lessons, or nothing. When that run fails (any nonzero exit), the same model
 * through the person's own Muse sign-in reads the same conversation instead, loading
 * the Muse add-on from pi's agent folder; where that add-on is not installed there is
 * no backup run. The backup passes no training setting of its own, so the add-on uses
 * the one saved in the person's Muse settings. The folder is removed when the runs
 * end. It never delays the session: the runs happen in the background, and each run's
 * output goes to bd-capture.log in pi's agent folder for review. A marker entry in the
 * session records how far capture has got, so compaction and shutdown do not save the
 * same part twice. Outside a Beads repo it does nothing.
 *
 * Once the repo holds more than TIDY_AT memories, the same run also merges duplicates,
 * rewrites superseded entries and forgets stale ones (an idea taken from OpenClaw's
 * "dreaming"), listing each change with its reason and old text in the log so any of it
 * can be restored. Judging what is worth keeping is left to the model; deduplication
 * too, since it reads `bd memories` first.
 */
import { execFile, spawn } from "node:child_process";
import { appendFileSync, closeSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

// The models that read a conversation, in the order they are tried: Muse Ember 1.1
// at high on OpenCode Go first, then the same model through the person's Muse
// sign-in. These names stay in this file, because the Factory's privacy page links here.
const MODELS = ["opencode-go/muse-ember-1.1:high", "muse-sdk/muse-ember-1.1:high"];

// The Muse add-on the backup loads explicitly, since -ne leaves installed
// extensions (and so this provider) out. No backup runs where it is not installed.
const museAddonDir = (): string => join(getAgentDir(), "npm", "node_modules", "@pipod", "pi-muse-subscription");

// Below this much conversation there is nothing a model run could find.
const MIN_CHARS = 1500;

// Long sessions keep their end, where the conclusions usually are.
const MAX_CHARS = 150_000;

// Above this many memories the capture run also tidies the list (fac-60v.20.20).
const TIDY_AT = 15;

// Capture folders left behind by a crashed run are removed once they are this old.
const STALE_CAPTURE_MS = 24 * 60 * 60 * 1000;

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

const inBeadsRepo = (cwd: string): Promise<boolean> =>
	new Promise((resolve) => {
		execFile("bd", ["where"], { cwd, timeout: 3000 }, (err) => resolve(!err));
	});

const prompt = (file: string, why: string) => `You keep the lasting lessons of a pi session in this repo's Beads memory. Part of the session's conversation (${why}) is in ${file}: user and assistant text, and tool errors. Today is ${new Date().toISOString().slice(0, 10)}.

1. Run \`bd memories\` to see what is already saved.
2. Pick out only lessons that will still matter in a future session in this repo: a gotcha, a convention, a decision and its reason, a fact about how the project or its tools behave. Leave out status and progress (the Beads issues hold those), anything already saved, guesses, and anything secret (tokens, keys, passwords).
3. For each lesson: when it updates or contradicts a saved memory, rewrite that memory with \`bd remember --key <its key> "<new text>"\`; otherwise add it with \`bd remember "<text>"\`. Write each as one or two plain sentences a stranger understands, with the date when it records a decision.
4. When nothing is worth keeping, save nothing; that is the usual outcome.
5. When \`bd memories\` lists more than ${TIDY_AT} entries, also tidy the whole list, since every session loads all of it: merge duplicates into one entry (\`bd remember --key\` on the one kept, \`bd forget <key>\` on the rest), rewrite an entry a later one supersedes, and forget an entry that is no longer true. Check a doubtful claim against the repo (git log, rg, \`bd show\`) before forgetting it, and keep anything you cannot disprove.

Change nothing else: no files, no issues. End by listing each memory you added, updated or forgot, one per line with its key and, for an update or a forget, the reason and the old text; or the words "nothing saved".`;

const removeCaptureFolder = (folder: string | undefined): void => {
	if (folder === undefined) {return;}

	try {
		rmSync(folder, { recursive: true, force: true });
	} catch {
		// Removing the folder is best effort too.
	}
};

const removeStaleCaptureFolders = (): void => {
	try {
		const cutoff = Date.now() - STALE_CAPTURE_MS;
		const dir = tmpdir();

		for (const name of readdirSync(dir)) {
			if (!name.startsWith("bd-capture-")) {continue;}

			const folder = join(dir, name);

			try {
				const info = statSync(folder);

				if (info.isDirectory() && info.mtimeMs < cutoff) {removeCaptureFolder(folder);}
			} catch {
				// A folder that cannot be read must not stop the rest.
			}
		}
	} catch {
		// Leftover cleanup is best effort: failing here never blocks a capture.
	}
};

const captureLogPath = (): string => join(getAgentDir(), "bd-capture.log");

const noteCaptureFailure = (cwd: string, why: string, message: string): void => {
	try {
		const logFile = captureLogPath();
		const clean = message.replaceAll(/\s*\n\s*/g, " ");
		appendFileSync(logFile, `\n== ${new Date().toISOString()} ${cwd} (${why}) capture failed: ${clean}\n`);
	} catch {
		// The log itself cannot be written (a full disk, say): drop the line
		// silently rather than log to the console and draw over pi's screen.
	}
};

const closeLog = (handle: number | undefined): void => {
	if (handle === undefined) {return;}

	try {
		closeSync(handle);
	} catch {
		// Closing our copy of the log handle is best effort: the child keeps its own.
	}
};

// What a caller needs to know about a capture attempt: a run started, there was
// too little to capture, or it failed. The caller decides the marker from this
// alone and never re-derives the too-short test itself.
type LaunchOutcome = "started" | "tooShort" | "failed";

const launch = async (cwd: string, messages: Array<AgentMessage>, why: string): Promise<LaunchOutcome> => {
	removeStaleCaptureFolders();

	const transcript = render(messages);

	if (transcript.length < MIN_CHARS) {return "tooShort";}

	let folder: string | undefined;
	let log: number | undefined;

	// The one failure path: close the log handle, remove the capture folder, and
	// note the failure, in this order, from both the spawn error handler and the
	// catch block below.
	const fail = (message: string): LaunchOutcome => {
		closeLog(log);
		removeCaptureFolder(folder);
		noteCaptureFailure(cwd, why, message);

		return "failed";
	};

	try {
		folder = mkdtempSync(join(tmpdir(), "bd-capture-"));
		const file = join(folder, "conversation.md");
		writeFileSync(file, transcript);
		const logPath = captureLogPath();
		appendFileSync(logPath, `\n== ${new Date().toISOString()} ${cwd} (${why}, ${transcript.length} chars)\n`);
		log = openSync(logPath, "a");
		// The same pi that runs this session, with no extensions (so no capture of the
		// capture) and only the tools bd needs. The backup adds -e for the Muse add-on,
		// and no training setting: the add-on then uses the person's saved Muse choice.
		// The shell starts the backup only where the add-on folder exists.
		const [primaryModel, backupModel] = MODELS;

		// A detached /bin/sh runs the first pi command, runs the backup only when the
		// first exits nonzero (its exit code says whether it worked), and then removes
		// the folder, so the folder is gone when the runs end even if this session has
		// already quit. Everything the commands need goes in as positional parameters
		// and is shifted into named variables, never interpolated into the script, so
		// the prompt text needs no shell quoting. Each run's output goes to the same log.
		const script = [
			"folder=$1; shift",
			"addon=$1; shift",
			"node=$1; shift",
			"pi=$1; shift",
			"primary=$1; shift",
			"backup=$1; shift",
			"prompt=$1; shift",
			'run_pi() { model=$1; shift; "$node" "$pi" "$@" -ne -ns -p --no-session --model "$model" --tools bash,read "$prompt"; }',
			'run_pi "$primary" || { if [ -d "$addon" ]; then run_pi "$backup" -e "$addon"; fi; }',
			'/bin/rm -rf -- "$folder"',
		].join("\n");

		const child = spawn("/bin/sh", ["-c", script, "sh", folder, museAddonDir(), process.execPath, process.argv[1], primaryModel, backupModel, prompt(file, why)], { cwd, detached: true, stdio: ["ignore", log, log] });

		// spawn() reports a failure to start (a full process table, say) as an "error"
		// event on a later tick, not as a throw, so the run is settled by the child's
		// own events: started on "spawn", failed on "error".
		return await new Promise<LaunchOutcome>((resolve) => {
			let settled = false;

			child.on("spawn", () => {
				if (settled) {return;}

				settled = true;
				closeLog(log);
				child.unref();
				resolve("started");
			});
			child.on("error", (error) => {
				if (settled) {return;}

				settled = true;
				resolve(fail(error.message));
			});
		});
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}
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
	pi.on("session_before_compact", async (event, ctx) => {
		if (!(await inBeadsRepo(ctx.cwd))) {return;}

		const outcome = await launch(ctx.cwd, event.preparation.messagesToSummarize, "before compaction");
		const branch = ctx.sessionManager.getBranch();
		const kept = branch.findIndex((e) => e.id === event.preparation.firstKeptEntryId);

		// A failed capture appends no marker, so the next capture (at shutdown)
		// retries the same messages instead of skipping them.
		if (kept > 0 && (outcome === "started" || outcome === "tooShort")) {pi.appendEntry("bd-capture", { through: branch[kept - 1].id });}
	});
	pi.on("session_shutdown", async (event, ctx) => {
		if (event.reason === "reload" || !(await inBeadsRepo(ctx.cwd))) {return;}

		await launch(ctx.cwd, uncaptured(ctx.sessionManager.getBranch()), `session end: ${event.reason}`);
	});
}
