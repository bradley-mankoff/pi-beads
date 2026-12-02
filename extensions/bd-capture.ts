/**
 * bd-capture: keeps a pi session's lasting lessons in its repo's Beads memory
 * (`bd remember`), so they outlive the session (fac-60v.20.19). A Project Manager's
 * memory is Beads only (the Human, 2026-10-22), and until now whatever a session
 * learned but did not write down was lost when its pane closed.
 *
 * When the session ends (quit, a signal from a closed pane, /new, /resume) and before
 * compaction summarises older messages away, it writes the not-yet-captured part of
 * the conversation (user and assistant text, and tool errors) to a temporary file and
 * starts a detached pi run on Muse Spark at high that saves only lasting lessons, or
 * nothing. It never delays the session: the run happens in the background, and its
 * output goes to bd-capture.log in pi's agent folder for review. A marker entry in the
 * session records how far capture has got, so compaction and shutdown do not save the
 * same part twice. Outside a Beads repo it does nothing.
 *
 * Once the repo holds more than TIDY_AT memories, the same run also merges duplicates,
 * rewrites superseded entries and forgets stale ones, OpenClaw's dreaming idea for
 * Beads, listing each change with its reason and old text in the log so any of it can
 * be restored. OpenClaw's session-memory hook and pre-compaction flush do the capture
 * part for OpenClaw sessions; pi has neither. Judging what is worth keeping is left to the model;
 * deduplication too, since it reads `bd memories` first.
 */
import { execFile, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

const MODEL = "opencode-go/muse-spark-1.3-contributor:high";

// Below this much conversation there is nothing a model run could find.
const MIN_CHARS = 1500;

// Long sessions keep their end, where the conclusions usually are.
const MAX_CHARS = 150_000;

// Above this many memories the capture run also tidies the list (fac-60v.20.20).
const TIDY_AT = 15;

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

const launch = (cwd: string, messages: Array<AgentMessage>, why: string): void => {
	const transcript = render(messages);

	if (transcript.length < MIN_CHARS) {return;}

	const file = join(mkdtempSync(join(tmpdir(), "bd-capture-")), "conversation.md");
	writeFileSync(file, transcript);
	const logPath = join(getAgentDir(), "bd-capture.log");
	appendFileSync(logPath, `\n== ${new Date().toISOString()} ${cwd} (${why}, ${transcript.length} chars)\n`);
	const log = openSync(logPath, "a");
	// The same pi that runs this session, with no extensions (so no capture of the
	// capture) and only the tools bd needs.
	const args = [process.argv[1], "-ne", "-ns", "-p", "--no-session", "--model", MODEL, "--tools", "bash,read", prompt(file, why)];
	spawn(process.execPath, args, { cwd, detached: true, stdio: ["ignore", log, log] }).unref();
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

		launch(ctx.cwd, event.preparation.messagesToSummarize, "before compaction");
		const branch = ctx.sessionManager.getBranch();
		const kept = branch.findIndex((e) => e.id === event.preparation.firstKeptEntryId);

		if (kept > 0) {pi.appendEntry("bd-capture", { through: branch[kept - 1].id });}
	});
	pi.on("session_shutdown", async (event, ctx) => {
		if (event.reason === "reload" || !(await inBeadsRepo(ctx.cwd))) {return;}

		launch(ctx.cwd, uncaptured(ctx.sessionManager.getBranch()), `session end: ${event.reason}`);
	});
}
