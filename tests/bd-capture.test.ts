/**
 * bd-capture tests at its two seams: the extension loaded with a stand-in
 * ExtensionAPI (which stores a conversation and launches the runner), and the
 * runner started as a program (which alone starts model runs and removes kept
 * conversations). A stand-in pi command records its arguments and the content
 * of the conversation file its prompt names, and a temporary agent folder
 * stands in for the person's real one. No test calls a real model.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import bdCapture from "../extensions/bd-capture.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PRIMARY_MODEL = "opencode-go/muse-ember-1.1:high";

const BACKUP_MODEL = "muse-sdk/muse-ember-1.1:high";

const MUSE_ADDON_FOLDER = "npm/node_modules/@pipod/pi-muse-subscription";

const RUNNER_PATH = fileURLToPath(new URL("../runner/bd-capture-runner.mjs", import.meta.url));

const SHARED_PATH = fileURLToPath(new URL("../bd-capture-shared.mjs", import.meta.url));

const EXTENSION_PATH = fileURLToPath(new URL("../extensions/bd-capture.ts", import.meta.url));

// One session as a whole process, for the starting-at-once test: it loads the
// extension, marks itself ready, waits for the go file, then takes its first
// prompt and reports whether a warning came with it. Two of these released
// together are two sessions starting at once in a way one process cannot:
// each claims the marker without the other pausing it.
const warningDriverSource = `import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import bdCapture from "${pathToFileURL(EXTENSION_PATH).href}";
const handlers = new Map();
bdCapture({
	appendEntry: () => undefined,
	on: (event, handler) => {
		handlers.set(event, handler);

		return () => undefined;
	},
});
writeFileSync(join(process.env.READY_DIR, String(process.pid)), "");
while (!existsSync(process.env.GO_FILE)) {}
const result = await handlers.get("before_agent_start")({ messageType: "user", type: "before_agent_start" }, { cwd: process.cwd(), sessionManager: { getBranch: () => [] } });
process.stdout.write(result?.message ? "told\\n" : "silent\\n");
`;

// One invocation of the stand-in pi command, as it recorded itself, including
// the content of the conversation file its prompt named (null if unreadable).
type RecordedRun = { args: Array<string>; beadsDir: string | null; beadsEnv: Record<string, string>; conversation: string | null; contributor: string | null; cwd: string; model: string };

type ShutdownHandler = (
	event: { reason: "quit"; type: "session_shutdown" },
	ctx: { cwd: string; sessionManager: { getBranch: () => Array<unknown> } },
) => Promise<void>;

type SessionStartHandler = (event: { reason: "startup"; type: "session_start" }, ctx: { cwd: string }) => Promise<void>;

type BeforeCompactHandler = (
	event: { preparation: { firstKeptEntryId: string; messagesToSummarize: Array<unknown> } },
	ctx: { cwd: string; sessionManager: { getBranch: () => Array<unknown> } },
) => Promise<void>;

// The hidden message a first prompt can carry, as the extension returns it.
type WarningMessage = { content: string; customType: string; display: boolean };

type BeforeAgentStartHandler = (
	event: { messageType: string; type: "before_agent_start" },
	ctx: { cwd: string; sessionManager: { getBranch: () => Array<unknown> } },
) => Promise<{ message: WarningMessage } | undefined>;

type AnyHandler = BeforeAgentStartHandler | BeforeCompactHandler | SessionStartHandler | ShutdownHandler;

const isShutdownHandler = (handler: AnyHandler): handler is ShutdownHandler => typeof handler === "function";

const isSessionStartHandler = (handler: AnyHandler): handler is SessionStartHandler => typeof handler === "function";

const isBeforeCompactHandler = (handler: AnyHandler): handler is BeforeCompactHandler => typeof handler === "function";

const isBeforeAgentStartHandler = (handler: AnyHandler): handler is BeforeAgentStartHandler => typeof handler === "function";

const fakePiSource = `import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const modelIndex = args.indexOf("--model");
const model = modelIndex >= 0 ? args[modelIndex + 1] : "";
const promptText = args[args.length - 1] ?? "";
const marker = "is in ";
const pathStart = promptText.indexOf(marker) + marker.length;
const pathEnd = promptText.indexOf(":", pathStart);
const conversationFile = pathStart >= marker.length && pathEnd > pathStart ? promptText.slice(pathStart, pathEnd) : "";
let conversation = null;
if (conversationFile) {
  try { conversation = readFileSync(conversationFile, "utf8"); } catch { conversation = null; }
}
const beadsEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("BEADS_") || name.startsWith("BD_")));
writeSync(1, "fake pi run: " + model + "\\n");
if (process.env.FAKE_FAIL_LINE) {
  writeSync(2, process.env.FAKE_FAIL_LINE + "\\n\\n");
}
const finish = () => {
  const failed = process.env.FAKE_FAIL_ALL === "1" || process.env.FAKE_FAIL_MODEL === model || (conversation !== null && conversation.includes("__fail__"));
  process.exit(failed ? 1 : 0);
};
if (process.env.FAKE_PRINT_BEADS_PASSWORD === "1") {
  // Print the Beads password in two writes, as a closing model text quoting
  // its environment might, so no single output chunk holds it whole.
  const passwordText = process.env.BEADS_DOLT_PASSWORD ?? "";
  const half = Math.floor(passwordText.length / 2);
  const lead = "quoting " + process.pid + ": ";
  const logPath = join(process.env.PI_CODING_AGENT_DIR, "bd-capture.log");
  writeSync(2, lead + passwordText.slice(0, half));
  // The second half waits until the lead is in the log, which shows the
  // runner has read the first write by itself.
  const printedAt = Date.now();
  const rest = setInterval(() => {
    if (readFileSync(logPath, "utf8").includes(lead) || Date.now() - printedAt > 60000) {
      clearInterval(rest);
      writeSync(2, passwordText.slice(half) + "\\n");
      finish();
    }
  }, 10);
} else if (conversation !== null && conversation.includes("__spawn_child__")) {
  // Stand in for pi's bash tool: a detached child that stays unless the
  // pi-like process cleans it up on SIGTERM, as pi does for its commands.
  let child;
  process.on("SIGTERM", () => { try { child.kill("SIGTERM"); } catch {} process.exit(143); });
  child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000);"], { detached: true, stdio: "ignore" });
  child.unref();
  appendFileSync(process.env.FAKE_CHILD_PIDS, child.pid + "\\n");
}
if (conversation !== null && conversation.includes("__ignore_term__")) {
  process.on("SIGTERM", () => {});
}
if (conversation !== null && conversation.includes("__leave_child__")) {
  // A detached command inheriting this process's output and outliving it:
  // the runner must not wait for it once this process has exited.
  const leaver = spawn("sleep", ["600"], { detached: true, stdio: "inherit" });
  leaver.unref();
  appendFileSync(process.env.FAKE_CHILD_PIDS, leaver.pid + "\\n");
}
// Recorded only now, so a recorded run has its signal handling and its
// commands in place.
appendFileSync(process.env.FAKE_RECORD, JSON.stringify({ args, beadsDir: process.env.BEADS_DIR ?? null, beadsEnv, conversation, contributor: process.env.PI_MUSE_SDK_CONTRIBUTOR ?? null, cwd: process.cwd(), model }) + "\\n");
if (process.env.FAKE_PRINT_BEADS_PASSWORD === "1") {
  // The finish is already scheduled by the password print above.
} else if (conversation !== null && (conversation.includes("__hang__") || conversation.includes("__spawn_child__"))) {
  // Ends by itself only if nothing stops it, and says so.
  setTimeout(() => {
    if (process.env.FAKE_SELF_ENDED) writeFileSync(process.env.FAKE_SELF_ENDED, "");
    process.exit(0);
  }, 120000);
} else if (process.env.FAKE_RELEASE) {
  // At work until the test creates the release file.
  const heldSince = Date.now();
  const held = setInterval(() => {
    if (existsSync(process.env.FAKE_RELEASE) || Date.now() - heldSince > 120000) {
      clearInterval(held);
      finish();
    }
  }, 10);
} else {
  finish();
}
`;

// Stand-in bd, following real bd 1.3.0 where it matters here: `where`
// names BEADS_DIR only when that folder stands, and otherwise falls back
// to a .beads in the current folder; `memories` likewise opens the current
// folder's store when BEADS_DIR is missing, and fails only when neither
// stands. FAKE_BD_MEMORIES_HANG prints its message, reports that it has in
// the file FAKE_BD_PRINTED names, then does not answer.
const fakeBdSource = `#!/bin/sh
if [ "$1" = "where" ] && [ -n "$BEADS_DIR" ] && [ -d "$BEADS_DIR" ]; then
  printf "%s\\n" "$BEADS_DIR"
  exit 0
fi
if [ "$1" = "where" ] && [ -d ".beads" ]; then
  printf "%s/.beads\\n" "$PWD"
  exit 0
fi
if [ "$1" = "memories" ]; then
  if [ -n "$BEADS_DIR" ] && [ ! -d "$BEADS_DIR" ] && [ ! -d ".beads" ]; then
    printf "Error: no beads database found\\nHint: fake bd cannot open %s\\n" "$BEADS_DIR" >&2
    exit 1
  fi
  if [ -n "$FAKE_BD_EXPECT_PASSWORD" ] && [ "$BEADS_DOLT_PASSWORD" != "$FAKE_BD_EXPECT_PASSWORD" ]; then
    printf "%s\\n" "Error: fake bd cannot open the store: password authentication failed" >&2
    exit 1
  fi
  if [ -n "$FAKE_BD_MEMORIES_HANG" ]; then
    printf "%s\\n" "Error: fake bd cannot reach the server" >&2
    : > "$FAKE_BD_PRINTED"
    exec sleep 120
  fi
  exit 0
fi
exit 1
`;

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

const isString = (value: unknown): value is string => typeof value === "string";

// The shape of one JSON line the stand-in pi writes from its own arguments.
const isRecordedRun = (value: unknown): value is RecordedRun => {
	if (value === null || typeof value !== "object") {return false;}

	if (!("args" in value) || !("beadsDir" in value) || !("beadsEnv" in value) || !("conversation" in value) || !("contributor" in value) || !("cwd" in value) || !("model" in value)) {return false;}

	return (
		Array.isArray(value.args) &&
		value.args.every(isString) &&
		(value.beadsDir === null || typeof value.beadsDir === "string") &&
		value.beadsEnv !== null &&
		typeof value.beadsEnv === "object" &&
		!Array.isArray(value.beadsEnv) &&
		Object.values(value.beadsEnv).every(isString) &&
		(value.conversation === null || typeof value.conversation === "string") &&
		(value.contributor === null || typeof value.contributor === "string") &&
		typeof value.cwd === "string" &&
		typeof value.model === "string"
	);
};

// The shape of the JSON record stored beside a kept conversation.
type StoredRecord = {
	beadsDir: string | null;
	beadsEnv?: Record<string, string>;
	capturedAt: string;
	firstFailureAt: string | null;
	lastError: string | null;
	lastTriedAt: string | null;
	projectFolder: string | null;
	sessionFolder: string;
	why: string;
};

const isStoredRecord = (value: unknown): value is StoredRecord => {
	if (value === null || typeof value !== "object") {return false;}

	if (!("beadsDir" in value) || !("capturedAt" in value) || !("firstFailureAt" in value) || !("lastError" in value) || !("lastTriedAt" in value)) {return false;}

	if (!("projectFolder" in value) || !("sessionFolder" in value) || !("why" in value)) {return false;}

	return (
		(value.beadsDir === null || typeof value.beadsDir === "string") &&
		(!("beadsEnv" in value) ||
			(value.beadsEnv !== null &&
				typeof value.beadsEnv === "object" &&
				!Array.isArray(value.beadsEnv) &&
				Object.values(value.beadsEnv).every(isString))) &&
		typeof value.capturedAt === "string" &&
		(value.firstFailureAt === null || typeof value.firstFailureAt === "string") &&
		(value.lastError === null || typeof value.lastError === "string") &&
		(value.lastTriedAt === null || typeof value.lastTriedAt === "string") &&
		(value.projectFolder === null || typeof value.projectFolder === "string") &&
		typeof value.sessionFolder === "string" &&
		typeof value.why === "string"
	);
};

// The part of pi's extension interface the fake provides. bd-capture touches only
// these two members: it registers handlers with `on` and appends its capture
// marker with `appendEntry`.
type FakePi = {
	appendEntry: (customType: string, data: { through?: string }) => void;
	on: (event: string, handler: AnyHandler) => () => undefined;
};

// Narrows the fake to ExtensionAPI for the one call that expects it, on the
// members checked here. No other ExtensionAPI member is called on the fake.
const isExtensionAPI = (value: FakePi): value is FakePi & ExtensionAPI => typeof value.appendEntry === "function" && typeof value.on === "function";

type Setup = {
	addonDir: string;
	agentDir: string;
	fakePiPath: string;
	appends: Array<{ customType: string; through: string | null }>;
	beforeCompact: (conversation: string, withBeads: boolean) => Promise<void>;
	firstPrompt: (cwd: string) => Promise<WarningMessage | undefined>;
	logPath: string;
	projectDir: string;
	recordPath: string;
	root: string;
	runRunner: (
		extraEnv: Record<string, string>,
		runnerPath?: string,
		options?: { agentDir?: string; removeEnv?: Array<string> },
	) => Promise<{ code: number | null }>;
	sameSessionPrompts: (cwd: string) => Promise<Array<WarningMessage | undefined>>;
	sessionStart: (cwd: string) => Promise<void>;
	shutdown: (conversation: string, withBeads: boolean) => Promise<void>;
	waitingDir: string;
	warningMarkerPath: string;
};

const messageBranch = (conversation: string): Array<unknown> => [
	{
		id: "m1",
		message: { content: [{ text: conversation, type: "text" }], role: "user" },
		parentId: null,
		timestamp: 0,
		type: "message",
	},
];

// The message one loaded extension brings to a prompt in cwd, if any.
const warningFrom = async (sessionHandlers: Map<string, AnyHandler>, cwd: string): Promise<WarningMessage | undefined> => {
	const handler = sessionHandlers.get("before_agent_start");

	assert.ok(handler && isBeforeAgentStartHandler(handler), "extension registers a before_agent_start handler");

	const result = await handler(
		{ messageType: "user", type: "before_agent_start" },
		{ cwd, sessionManager: { getBranch: () => [] } },
	);

	return result?.message;
};

const setup = (t: TestContext, options: { failModel: string; withAddon: boolean; withOpenCodeGo: boolean }): Setup => {
	const root = mkdtempSync(join(tmpdir(), "bd-capture-test-"));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	const binDir = join(root, "bin");
	const addonDir = join(agentDir, MUSE_ADDON_FOLDER);
	const recordPath = join(root, "record.jsonl");
	const fakePiPath = join(root, "fake-pi.mjs");
	const waitingDir = join(agentDir, "bd-capture-waiting");

	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });

	if (options.withAddon) {mkdirSync(addonDir, { recursive: true });}

	if (options.withOpenCodeGo) {writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ "opencode-go": { key: "test-key", type: "api_key" } }));}

	writeFileSync(fakePiPath, fakePiSource);
	writeFileSync(join(binDir, "bd"), fakeBdSource);
	chmodSync(join(binDir, "bd"), 0o755);

	const savedEnv = new Map<string, string | undefined>();

	for (const name of [
		"PI_CODING_AGENT_DIR",
		"PATH",
		"FAKE_RECORD",
		"FAKE_FAIL_MODEL",
		"FAKE_FAIL_ALL",
		"OPENCODE_API_KEY",
		"PI_MUSE_SDK_CONTRIBUTOR",
		...Object.keys(process.env).filter((name) => name.startsWith("BEADS_") || name.startsWith("BD_")),
	]) {
		savedEnv.set(name, process.env[name]);
	}

	const savedArgv1 = process.argv[1];

	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
	process.env.FAKE_RECORD = recordPath;
	process.env.FAKE_FAIL_MODEL = options.failModel;
	process.env.FAKE_FAIL_ALL = "0";
	delete process.env.OPENCODE_API_KEY;
	delete process.env.PI_MUSE_SDK_CONTRIBUTOR;

	for (const name of Object.keys(process.env)) {
		if (name.startsWith("BEADS_") || name.startsWith("BD_")) {delete process.env[name];}
	}

	// The command the extension launches is the pi it runs under: process.argv[1].
	process.argv[1] = fakePiPath;

	t.after(() => {
		for (const name of Object.keys(process.env)) {
			if (name.startsWith("BEADS_") || name.startsWith("BD_")) {delete process.env[name];}
		}

		for (const [name, value] of savedEnv) {
			if (value === undefined) {delete process.env[name];}
			else {process.env[name] = value;}
		}

		process.argv[1] = savedArgv1;
		rmSync(root, { force: true, recursive: true });
	});

	const appends: Array<{ customType: string; through: string | null }> = [];

	// One loaded extension, as one pi session holds it. Loading it again makes
	// another session in the same agent folder, for the warning's once-a-day rule.
	const loadSession = (): Map<string, AnyHandler> => {
		const sessionHandlers = new Map<string, AnyHandler>();

		const fakePi: FakePi = {
			appendEntry: (customType: string, data: { through?: string }) => {
				appends.push({ customType, through: data.through ?? null });

				return undefined;
			},
			on: (event: string, handler: AnyHandler) => {
				sessionHandlers.set(event, handler);

				return () => undefined;
			},
		};

		assert.ok(isExtensionAPI(fakePi), "fake provides the ExtensionAPI members bd-capture uses");
		bdCapture(fakePi);

		return sessionHandlers;
	};

	const handlers = loadSession();

	const shutdown = async (conversation: string, withBeads: boolean): Promise<void> => {
		if (withBeads) {
			mkdirSync(join(projectDir, ".beads"), { recursive: true });
		} else {
			rmSync(join(projectDir, ".beads"), { force: true, recursive: true });
		}

		const handler = handlers.get("session_shutdown");

		assert.ok(handler && isShutdownHandler(handler), "extension registers a session_shutdown handler");
		await handler({ reason: "quit", type: "session_shutdown" }, { cwd: projectDir, sessionManager: { getBranch: () => messageBranch(conversation) } });
	};

	const sessionStart = async (cwd: string): Promise<void> => {
		const handler = handlers.get("session_start");

		assert.ok(handler && isSessionStartHandler(handler), "extension registers a session_start handler");
		await handler({ reason: "startup", type: "session_start" }, { cwd });
	};

	const beforeCompact = async (conversation: string, withBeads: boolean): Promise<void> => {
		if (withBeads) {
			mkdirSync(join(projectDir, ".beads"), { recursive: true });
		} else {
			rmSync(join(projectDir, ".beads"), { force: true, recursive: true });
		}

		const handler = handlers.get("session_before_compact");

		assert.ok(handler && isBeforeCompactHandler(handler), "extension registers a session_before_compact handler");

		const branch: Array<unknown> = [
			...messageBranch(conversation),
			{
				id: "m2",
				message: { content: [{ text: "later text", type: "text" }], role: "user" },
				parentId: "m1",
				timestamp: 1,
				type: "message",
			},
		];

		const messagesToSummarize: Array<unknown> = [{ content: [{ text: conversation, type: "text" }], role: "user" }];

		await handler(
			{ preparation: { firstKeptEntryId: "m2", messagesToSummarize } },
			{ cwd: projectDir, sessionManager: { getBranch: () => branch } },
		);
	};

	const firstPrompt = async (cwd: string): Promise<WarningMessage | undefined> => warningFrom(loadSession(), cwd);

	const sameSessionPrompts = async (cwd: string): Promise<Array<WarningMessage | undefined>> => {
		const sessionHandlers = loadSession();

		return [await warningFrom(sessionHandlers, cwd), await warningFrom(sessionHandlers, cwd)];
	};

	const runRunner = async (
		extraEnv: Record<string, string>,
		runnerPath: string = RUNNER_PATH,
		options: { agentDir?: string; removeEnv?: Array<string> } = {},
	): Promise<{ code: number | null }> => {
		const env = { ...process.env, ...extraEnv };

		for (const name of options.removeEnv ?? []) {
			delete env[name];
		}

		const child = spawn(
			process.execPath,
			[
				runnerPath,
				"--agent-dir",
				options.agentDir ?? agentDir,
				"--models",
				JSON.stringify([PRIMARY_MODEL, BACKUP_MODEL]),
				"--pi-node",
				process.execPath,
				"--pi-entry",
				fakePiPath,
			],
			{ env, stdio: "ignore" },
		);

		const code: number | null = await new Promise((resolve) => {
			child.on("close", (closeCode) => resolve(closeCode));
			child.on("error", () => resolve(null));
		});

		return { code };
	};

	return {
		addonDir,
		agentDir,
		fakePiPath,
		appends,
		beforeCompact,
		firstPrompt,
		logPath: join(agentDir, "bd-capture.log"),
		projectDir,
		recordPath,
		root,
		runRunner,
		sameSessionPrompts,
		sessionStart,
		shutdown,
		waitingDir,
		warningMarkerPath: join(agentDir, "bd-capture-warned-at"),
	};
};

const readRecords = (recordPath: string): Array<RecordedRun> => {
	const lines = readFileSync(recordPath, "utf8").trim().split("\n");

	const parsed: Array<unknown> = lines.map((line) => {
		const value: unknown = JSON.parse(line);

		return value;
	});

	const records = parsed.filter(isRecordedRun);

	assert.equal(records.length, lines.length, "stand-in pi recorded well-formed runs");

	return records;
};

const tryReadRecords = (recordPath: string): Array<RecordedRun> => {
	if (!existsSync(recordPath)) {return [];}

	const records: Array<RecordedRun> = [];

	for (const line of readFileSync(recordPath, "utf8").split("\n")) {
		if (!line.trim()) {continue;}

		try {
			const value: unknown = JSON.parse(line);

			if (isRecordedRun(value)) {records.push(value);}
		} catch {
			// A line still being written is read on the next poll.
		}
	}

	return records;
};

const waitUntil = async (label: string, check: () => boolean): Promise<void> => {
	const deadline = Date.now() + 60_000;

	while (Date.now() < deadline) {
		if (check()) {return;}

		await sleep(10);
	}

	assert.ok(check(), label);
};

const isProcessThere = (pid: number): boolean => {
	try {
		process.kill(pid, 0);

		return true;
	} catch {
		return false;
	}
};

// The commands the stand-in pi started and left running, by pid.
const readPids = (path: string): Array<number> => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(Number) : []);

const killAll = (pids: Array<number>): void => {
	for (const pid of pids) {
		if (isProcessThere(pid)) {process.kill(pid, "SIGKILL");}
	}
};

// A runner releases its lock last, so no lock means it has finished.
const isRunnerFinished = (agentDir: string): boolean => !existsSync(join(agentDir, "bd-capture-runner.lock"));

// Launches two runners at once and holds the working one's model run until the
// other has left, or has wrongly started a run of its own.
const launchTwoAtOnce = async (runRunner: Setup["runRunner"], recordPath: string, releasePath: string): Promise<Array<{ code: number | null }>> => {
	const launches = [runRunner({ FAKE_RELEASE: releasePath }), runRunner({ FAKE_RELEASE: releasePath })];
	let isOneGone = false;

	void Promise.race(launches).then(() => {
		isOneGone = true;
	});
	await waitUntil("one launch left while the other was at work", () => isOneGone || tryReadRecords(recordPath).length >= 2);
	writeFileSync(releasePath, "");

	return Promise.all(launches);
};

const LONGEST_SHORT_LIMIT_MS = 60_000;

// Launches with a short time limit. A stand-in stopped before it reported that
// it started proves nothing, so the kept conversation is then set up afresh and
// launched again with a longer limit.
const launchWithShortLimit = async (options: {
	firstLimitMs: number;
	launch: (limitMs: string) => Promise<{ code: number | null }>;
	setUp: () => void;
	stoppedBeforeReporting: () => boolean;
}): Promise<{ code: number | null }> => {
	for (let limitMs = options.firstLimitMs; ; limitMs = Math.min(limitMs * 2, LONGEST_SHORT_LIMIT_MS)) {
		options.setUp();

		const result = await options.launch(String(limitMs));

		if (limitMs === LONGEST_SHORT_LIMIT_MS || !options.stoppedBeforeReporting()) {return result;}
	}
};

const waitingFolders = (waitingDir: string): Array<string> => {
	if (!existsSync(waitingDir)) {return [];}

	return readdirSync(waitingDir).filter((name) => !name.startsWith("."));
};

const readWaitingRecord = (waitingDir: string, folder: string): StoredRecord => {
	const value: unknown = JSON.parse(readFileSync(join(waitingDir, folder, "record.json"), "utf8"));

	assert.ok(isStoredRecord(value), "waiting folder holds a well-formed record");

	return value;
};

const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

// Writes one kept conversation exactly as the extension store writes it, so the
// runner tests can seed the waiting folder through the runner's own seam.
const seedWaiting = (
	waitingDir: string,
	options: {
		beadsDir?: string | null;
		beadsEnv?: Record<string, string>;
		capturedAt?: string;
		conversation: string;
		firstFailureAt?: string | null;
		lastError?: string | null;
		lastTriedAt?: string | null;
		name: string;
		omitBeadsDir?: boolean;
		omitBeadsEnv?: boolean;
		projectFolder: string | null;
		sessionFolder: string;
	},
): void => {
	const folder = join(waitingDir, options.name);

	mkdirSync(folder, { mode: 0o700, recursive: true });
	writeFileSync(join(folder, "conversation.md"), options.conversation, { mode: 0o600 });

	const record: StoredRecord = {
		beadsDir: options.beadsDir ?? null,
		beadsEnv: options.beadsEnv ?? {},
		capturedAt: options.capturedAt ?? "2026-01-01T00:00:00.000Z",
		firstFailureAt: options.firstFailureAt ?? null,
		lastError: options.lastError ?? null,
		lastTriedAt: options.lastTriedAt ?? null,
		projectFolder: options.projectFolder,
		sessionFolder: options.sessionFolder,
		why: "session end: quit",
	};

	const omitted = new Set([...(options.omitBeadsDir ? ["beadsDir"] : []), ...(options.omitBeadsEnv ? ["beadsEnv"] : [])]);
	const written = omitted.size === 0 ? record : Object.fromEntries(Object.entries(record).filter(([key]) => !omitted.has(key)));

	writeFileSync(join(folder, "record.json"), JSON.stringify(written, null, 2) + "\n", { mode: 0o600 });
};

const longConversation = "A lasting lesson about this project: " + "the capture writes its conversation file before starting the model run. ".repeat(30);

void test("runs Muse Ember on OpenCode Go first and starts no backup when that run exits 0", async (t) => {
	const { agentDir, logPath, recordPath, shutdown, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	await shutdown(longConversation, true);
	await waitUntil("kept conversation was removed after the successful run", () => waitingFolders(waitingDir).length === 0 && existsSync(recordPath) && isRunnerFinished(agentDir));

	const records = readRecords(recordPath);

	assert.equal(records.length, 1);
	assert.equal(records[0].model, PRIMARY_MODEL);
	assert.deepEqual(records[0].args.slice(0, 8), ["-ne", "-ns", "-p", "--no-session", "--model", PRIMARY_MODEL, "--tools", "bash,read"]);
	assert.equal(records[0].args.includes("-e"), false);

	assert.ok(readFileSync(logPath, "utf8").includes("capture saved"), "log line names the save");
});

void test("gives the same conversation to the Muse backup, with the Muse add-on and no training setting, when the first run exits 1", async (t) => {
	const { agentDir, addonDir, logPath, recordPath, shutdown, waitingDir } = setup(t, { failModel: PRIMARY_MODEL, withAddon: true, withOpenCodeGo: true });

	await shutdown(longConversation, true);
	await waitUntil("kept conversation was removed after the backup run", () => waitingFolders(waitingDir).length === 0 && tryReadRecords(recordPath).length >= 2 && isRunnerFinished(agentDir));

	const records = readRecords(recordPath);

	assert.equal(records.length, 2);
	assert.equal(records[0].model, PRIMARY_MODEL);
	assert.equal(records[1].model, BACKUP_MODEL);
	// The prompt (last argument, naming the one conversation file) is unchanged.
	assert.equal(records[1].args.at(-1), records[0].args.at(-1));
	// Each run read the conversation this test supplied from that file (its
	// opening sentences, verbatim, without the trailing repeat's final space
	// that rendering trims).
	const suppliedOpening = "A lasting lesson about this project: the capture writes its conversation file before starting the model run.";

	assert.ok(records[0].conversation?.includes(suppliedOpening), "first run read the supplied conversation");
	assert.ok(records[1].conversation?.includes(suppliedOpening), "backup run read the supplied conversation");
	assert.deepEqual(records[1].args.slice(0, 10), ["-e", addonDir, "-ne", "-ns", "-p", "--no-session", "--model", BACKUP_MODEL, "--tools", "bash,read"]);
	assert.equal(records[0].contributor, null);
	assert.equal(records[1].contributor, null);
	assert.equal(records[1].args.some((arg) => arg.toLowerCase().includes("contributor")), false);
	// The log shows what each run said.
	const log = readFileSync(logPath, "utf8");

	assert.ok(log.includes(`fake pi run: ${PRIMARY_MODEL}`), "log shows the first run's output");
	assert.ok(log.includes(`fake pi run: ${BACKUP_MODEL}`), "log shows the backup run's output");
});

void test("starts no backup when there is no Muse add-on and keeps the conversation waiting when the first run exits 1", async (t) => {
	const { agentDir, recordPath, shutdown, waitingDir } = setup(t, { failModel: PRIMARY_MODEL, withAddon: false, withOpenCodeGo: true });

	await shutdown(longConversation, true);
	await waitUntil("the failed conversation is waiting with its failure recorded", () => {
		const folders = waitingFolders(waitingDir);

		return folders.length === 1 && tryReadRecords(recordPath).length === 1 && readWaitingRecord(waitingDir, folders[0]).lastTriedAt !== null && isRunnerFinished(agentDir);
	});

	const records = readRecords(recordPath);
	const folders = waitingFolders(waitingDir);
	const record = readWaitingRecord(waitingDir, folders[0]);

	assert.equal(records.length, 1);
	assert.equal(records[0].model, PRIMARY_MODEL);
	assert.ok(record.lastError?.includes(PRIMARY_MODEL), "last error names the failed primary model");
});

void test("after a run on both models fails the conversation stays waiting, readable by the person only, with its failure recorded", async (t) => {
	const { agentDir, projectDir, recordPath, shutdown, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	process.env.FAKE_FAIL_ALL = "1";
	await shutdown(longConversation, true);
	await waitUntil("the failed conversation is waiting with its failure recorded", () => {
		const folders = waitingFolders(waitingDir);

		return folders.length === 1 && tryReadRecords(recordPath).length === 2 && readWaitingRecord(waitingDir, folders[0]).lastTriedAt !== null && isRunnerFinished(agentDir);
	});

	const records = readRecords(recordPath);
	const folders = waitingFolders(waitingDir);
	const folder = folders[0];
	const record = readWaitingRecord(waitingDir, folder);

	assert.equal(records.length, 2);
	assert.equal(statSync(join(waitingDir, folder)).mode & 0o777, 0o700, "kept folder is readable by the person only");
	assert.equal(statSync(join(waitingDir, folder, "conversation.md")).mode & 0o777, 0o600, "kept conversation is readable by the person only");
	assert.ok(readFileSync(join(waitingDir, folder, "conversation.md"), "utf8").includes("A lasting lesson about this project:"), "kept conversation holds the supplied text");
	assert.equal(record.sessionFolder, projectDir);
	// bd where prints the physical folder, whose /var prefix resolves to /private/var.
	assert.equal(record.projectFolder, realpathSync(projectDir));
	assert.equal(record.why, "session end: quit");
	assert.ok(!Number.isNaN(Date.parse(record.capturedAt)), "record holds when it was captured");
	assert.ok(record.firstFailureAt !== null && !Number.isNaN(Date.parse(record.firstFailureAt)), "record holds its first failure");
	assert.ok(record.lastTriedAt !== null && !Number.isNaN(Date.parse(record.lastTriedAt)), "record holds its last try");
	assert.ok(record.firstFailureAt !== null && record.lastTriedAt !== null && record.firstFailureAt <= record.lastTriedAt, "first failure is no later than the last try");
	assert.ok(record.lastError?.includes(PRIMARY_MODEL), "last error names the failed primary model");
	assert.ok(record.lastError?.includes(BACKUP_MODEL), "last error names the failed backup model");
});

void test("after a failed try the record's last error names the last non-empty line each model's run printed, cut to 300 characters", async (t) => {
	const { projectDir, recordPath, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-FAILLINE a waiting conversation to try", name: "failline", projectFolder: projectDir, sessionFolder: projectDir });

	// The stand-in prints this line (then blank lines) and exits 1 on every
	// model, as a withdrawn model is refused.
	const failLine = `410: ModelDeprecated ${"x".repeat(400)}`;
	const { code } = await runRunner({ FAKE_FAIL_ALL: "1", FAKE_FAIL_LINE: failLine });

	assert.equal(code, 0);
	assert.equal(readRecords(recordPath).length, 2, "both models were tried");

	const record = readWaitingRecord(waitingDir, "failline");
	const segments = record.lastError?.split("; ") ?? [];

	assert.equal(segments.length, 2, "the last error holds one part for each model tried");
	assert.ok(segments[0].includes(PRIMARY_MODEL), "the first part names the first model");
	assert.ok(segments[0].includes("410: ModelDeprecated"), "the first part names what its run printed");
	assert.ok(segments[1].includes(BACKUP_MODEL), "the second part names the backup model");
	assert.ok(segments[1].includes("410: ModelDeprecated"), "the second part names what its run printed");
	assert.ok(record.lastError?.includes(failLine.slice(0, 300)), "the printed line is cut to 300 characters");
	assert.equal(record.lastError?.includes("x".repeat(300)), false, "nothing past 300 characters of the printed line is recorded");
});

void test("opening a later session in any folder tries again, and a success removes the kept conversation", async (t) => {
	const { agentDir, projectDir, recordPath, root, sessionStart, shutdown, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	process.env.FAKE_FAIL_ALL = "1";
	await shutdown(longConversation, true);
	await waitUntil("the failed conversation is waiting", () => {
		const folders = waitingFolders(waitingDir);

		return folders.length === 1 && readWaitingRecord(waitingDir, folders[0]).lastTriedAt !== null && isRunnerFinished(agentDir);
	});

	process.env.FAKE_FAIL_ALL = "0";

	const elsewhere = join(root, "elsewhere");

	mkdirSync(elsewhere, { recursive: true });
	await sessionStart(elsewhere);
	await waitUntil("the retry removed the kept conversation after a successful run", () => waitingFolders(waitingDir).length === 0 && tryReadRecords(recordPath).length === 3 && isRunnerFinished(agentDir));

	const records = readRecords(recordPath);

	assert.equal(records.length, 3);
	assert.equal(records[2].model, PRIMARY_MODEL);
	assert.equal(records[2].cwd, realpathSync(projectDir));
	assert.ok(records[2].conversation?.includes("A lasting lesson about this project:"), "retry read the kept conversation");
});

void test("a runner launched with another project's BEADS_DIR still runs its model in the conversation's own Beads store", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const ownBeadsDir = join(projectDir, ".beads");
	const otherBeadsDir = join(root, "other-project", ".beads");

	mkdirSync(ownBeadsDir, { recursive: true });
	mkdirSync(otherBeadsDir, { recursive: true });
	seedWaiting(waitingDir, {
		beadsDir: ownBeadsDir,
		conversation: "CONV-OWNBEADS a waiting conversation for this project",
		name: "ownbeads",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});

	const { code } = await runRunner({ BEADS_DIR: otherBeadsDir, FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 1);
	assert.equal(records[0].beadsDir, ownBeadsDir, "the model run was pointed at this conversation's own Beads store, not the launching session's");
	assert.deepEqual(waitingFolders(waitingDir), [], "the kept conversation was removed after its successful run");
});

void test("a conversation captured through BEADS_DIR is saved in that store by a later launch without it", async (t) => {
	const { agentDir, projectDir, recordPath, root, runRunner, shutdown, waitingDir } = setup(t, {
		failModel: "",
		withAddon: true,
		withOpenCodeGo: true,
	});

	const otherProject = join(root, "other-project");
	const otherBeadsDir = join(otherProject, ".beads");

	mkdirSync(otherBeadsDir, { recursive: true });

	// The session folder has no .beads of its own; BEADS_DIR names the other
	// project's store, as bd's own docs recommend for a separate Beads
	// repository. The first tries fail, so the conversation waits.
	process.env.BEADS_DIR = otherBeadsDir;
	process.env.FAKE_FAIL_ALL = "1";

	try {
		await shutdown(longConversation, false);
	} finally {
		delete process.env.BEADS_DIR;
	}

	await waitUntil("the captured conversation is waiting with its failure recorded", () => {
		const folders = waitingFolders(waitingDir);

		return (
			folders.length === 1 &&
			tryReadRecords(recordPath).length === 2 &&
			readWaitingRecord(waitingDir, folders[0]).lastTriedAt !== null &&
			isRunnerFinished(agentDir)
		);
	});

	const folders = waitingFolders(waitingDir);
	const stored = readWaitingRecord(waitingDir, folders[0]);

	assert.equal(stored.sessionFolder, projectDir, "the record holds the session's folder");
	assert.equal(stored.projectFolder, otherProject, "the record holds the main folder BEADS_DIR named");
	assert.equal(stored.beadsDir, otherBeadsDir, "the record holds the Beads store named at capture");

	process.env.FAKE_FAIL_ALL = "0";

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" }, RUNNER_PATH, { removeEnv: ["BEADS_DIR"] });

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 3, "the later launch tried the conversation again");
	assert.equal(records[2].beadsDir, otherBeadsDir, "the later launch ran its model in the captured store although BEADS_DIR was not exported");
	assert.equal(records[2].cwd, realpathSync(projectDir));
	assert.deepEqual(waitingFolders(waitingDir), [], "the kept conversation was removed after its successful run");
});

void test("a conversation stored before records named their Beads store still runs in its project's store when BEADS_DIR points elsewhere", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const ownBeadsDir = join(projectDir, ".beads");
	const otherBeadsDir = join(root, "other-project", ".beads");

	mkdirSync(ownBeadsDir, { recursive: true });
	mkdirSync(otherBeadsDir, { recursive: true });
	seedWaiting(waitingDir, {
		conversation: "CONV-LEGACYBEADS stored before records named their Beads store",
		name: "legacybeads",
		omitBeadsDir: true,
		omitBeadsEnv: true,
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});

	const { code } = await runRunner({ BEADS_DIR: otherBeadsDir, BEADS_DOLT_SERVER_PORT: "33917", FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 1);
	assert.equal(records[0].beadsDir, ownBeadsDir, "the model run was pointed at the project's own Beads store, not the launching session's");
	assert.deepEqual(records[0].beadsEnv, { BEADS_DIR: ownBeadsDir }, "no Beads setting from the launching session reached the model run of a record stored before settings were recorded");
	assert.deepEqual(waitingFolders(waitingDir), [], "the kept conversation was removed after its successful run");
});

void test("a runner launched with another project's Dolt server settings still runs its model with only the settings captured for that conversation", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const ownBeadsDir = join(projectDir, ".beads");
	const otherBeadsDir = join(root, "other-project", ".beads");

	mkdirSync(ownBeadsDir, { recursive: true });
	mkdirSync(otherBeadsDir, { recursive: true });
	seedWaiting(waitingDir, {
		beadsDir: ownBeadsDir,
		beadsEnv: { BEADS_DOLT_SERVER_DATABASE: "own-db" },
		conversation: "CONV-OWNDOLT a waiting conversation for this project",
		name: "owndolt",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});

	const { code } = await runRunner({
		BEADS_DB: otherBeadsDir,
		BEADS_DIR: otherBeadsDir,
		BEADS_DOLT_SERVER_DATABASE: "ax",
		BEADS_DOLT_SERVER_MODE: "1",
		BEADS_DOLT_SERVER_PORT: "33917",
		FAKE_FAIL_ALL: "0",
		FAKE_FAIL_MODEL: "",
	});

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 1);
	assert.deepEqual(
		records[0].beadsEnv,
		{ BEADS_DIR: ownBeadsDir, BEADS_DOLT_SERVER_DATABASE: "own-db" },
		"only the settings recorded at capture reached the model run, over the launching session's",
	);
	assert.deepEqual(waitingFolders(waitingDir), [], "the kept conversation was removed after its successful run");
});

void test("a conversation captured with Dolt server settings is retried with those settings by a later launch without them, and no password is recorded", async (t) => {
	const { agentDir, projectDir, recordPath, runRunner, shutdown, waitingDir } = setup(t, {
		failModel: "",
		withAddon: true,
		withOpenCodeGo: true,
	});

	mkdirSync(join(projectDir, ".beads"), { recursive: true });

	// The capturing session reaches its store through a Dolt server, as bd's
	// own docs describe with exported server variables, and carries a server
	// password. The first tries fail, so the conversation waits.
	process.env.BEADS_DOLT_PASSWORD = "capture-password-not-recorded";
	process.env.BEADS_DOLT_SERVER_DATABASE = "bx";
	process.env.BEADS_DOLT_SERVER_MODE = "1";
	process.env.BEADS_DOLT_SERVER_PORT = "33918";
	process.env.FAKE_FAIL_ALL = "1";

	try {
		await shutdown(longConversation, true);
	} finally {
		delete process.env.BEADS_DOLT_PASSWORD;
		delete process.env.BEADS_DOLT_SERVER_DATABASE;
		delete process.env.BEADS_DOLT_SERVER_MODE;
		delete process.env.BEADS_DOLT_SERVER_PORT;
	}

	await waitUntil("the captured conversation is waiting with its failure recorded", () => {
		const folders = waitingFolders(waitingDir);

		return (
			folders.length === 1 &&
			tryReadRecords(recordPath).length === 2 &&
			readWaitingRecord(waitingDir, folders[0]).lastTriedAt !== null &&
			isRunnerFinished(agentDir)
		);
	});

	const folders = waitingFolders(waitingDir);
	const stored = readWaitingRecord(waitingDir, folders[0]);
	const capturedEnv = { BEADS_DOLT_SERVER_DATABASE: "bx", BEADS_DOLT_SERVER_MODE: "1", BEADS_DOLT_SERVER_PORT: "33918" };
	const recordText = readFileSync(join(waitingDir, folders[0], "record.json"), "utf8");

	assert.deepEqual(stored.beadsEnv, capturedEnv, "the record holds the store-choosing settings the capturing session had");
	assert.equal(recordText.includes("capture-password-not-recorded"), false, "the record holds no password value");
	assert.equal(recordText.includes("BEADS_DOLT_PASSWORD"), false, "the record names no password variable");

	const firstRecords = readRecords(recordPath);
	const expectedRunEnv = { ...capturedEnv, BEADS_DIR: stored.beadsDir };
	const expectedFirstRunEnv = { ...expectedRunEnv, BEADS_DOLT_PASSWORD: "capture-password-not-recorded" };

	assert.deepEqual(firstRecords[0].beadsEnv, expectedFirstRunEnv, "the first tries ran with the captured settings and the password the launching session had");
	assert.deepEqual(firstRecords[1].beadsEnv, expectedFirstRunEnv, "the backup try ran with the captured settings and the password the launching session had");

	process.env.FAKE_FAIL_ALL = "0";

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" }, RUNNER_PATH, {
		removeEnv: ["BEADS_DOLT_PASSWORD", "BEADS_DOLT_SERVER_DATABASE", "BEADS_DOLT_SERVER_MODE", "BEADS_DOLT_SERVER_PORT"],
	});

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 3, "the later launch tried the conversation again");
	assert.deepEqual(records[2].beadsEnv, expectedRunEnv, "the later launch ran its model with the captured server settings although they were not exported");
	assert.deepEqual(waitingFolders(waitingDir), [], "the kept conversation was removed after its successful run");
});

void test("when the project's store cannot be opened, no model run starts, the conversation stays kept with bd's message recorded, and two such failures stop the launch", async (t) => {
	const { logPath, projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const missingStore = join(root, "missing-store");
	const otherBeadsDir = join(root, "other-project", ".beads");

	mkdirSync(otherBeadsDir, { recursive: true });

	// The captured store is never created, so fake bd memories cannot open it.
	// The launching session's BEADS_DIR names an existing other store, so the
	// check can only fail by using the captured store, as a model run would.
	seedWaiting(waitingDir, {
		beadsDir: missingStore,
		capturedAt: "2026-02-01T00:00:00.000Z",
		conversation: "CONV-CLOSED-A store cannot be opened",
		name: "closed-a",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});
	seedWaiting(waitingDir, {
		beadsDir: missingStore,
		capturedAt: "2026-02-02T00:00:00.000Z",
		conversation: "CONV-CLOSED-B store cannot be opened",
		name: "closed-b",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});
	seedWaiting(waitingDir, {
		beadsDir: missingStore,
		capturedAt: "2026-02-03T00:00:00.000Z",
		conversation: "CONV-CLOSED-C never reached in this launch",
		name: "closed-c",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});

	const { code } = await runRunner({ BEADS_DIR: otherBeadsDir, FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);
	assert.equal(existsSync(recordPath), false, "no model run started when the store could not be opened");
	assert.deepEqual(waitingFolders(waitingDir).sort(), ["closed-a", "closed-b", "closed-c"], "every conversation stays kept");

	const expectedMessage = `Error: no beads database found\nHint: fake bd cannot open ${missingStore}`;

	for (const folder of ["closed-a", "closed-b"]) {
		const record = readWaitingRecord(waitingDir, folder);

		assert.equal(record.lastError, expectedMessage, "the record holds bd's own message as the last error");
		assert.ok(record.firstFailureAt !== null && !Number.isNaN(Date.parse(record.firstFailureAt)), "the failed check set the first failure time");
		assert.ok(record.lastTriedAt !== null && record.firstFailureAt !== null && record.firstFailureAt <= record.lastTriedAt, "the failed check counts as a try");
	}

	const untouched = readWaitingRecord(waitingDir, "closed-c");

	assert.equal(untouched.firstFailureAt, null, "two failed checks in a row stopped the launch before the third conversation");
	assert.equal(untouched.lastTriedAt, null, "the third conversation was not tried in this launch");
	assert.equal(untouched.lastError, null, "the third conversation holds no error from this launch");

	const log = readFileSync(logPath, "utf8");

	assert.ok(log.includes("capture failed"), "the log names the failed try");
	assert.ok(log.includes(expectedMessage), "the log carries bd's message for the failed try");
});

void test("when bd resolves a different store than the captured one, no model run starts and the conversation stays kept", async (t) => {
	const { logPath, projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const missingStore = join(root, "missing-store");

	// The session folder has a store of its own, as a repo worked in with
	// BEADS_DIR exported to another project would. Fake bd follows real bd
	// 1.3.0 here: with BEADS_DIR missing it falls back to this folder's
	// store, so `bd memories` alone would open the wrong store and pass.
	mkdirSync(join(projectDir, ".beads"), { recursive: true });
	seedWaiting(waitingDir, {
		beadsDir: missingStore,
		conversation: "CONV-FALLBACK captured store is gone, session folder has its own",
		name: "fallback",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);
	assert.equal(existsSync(recordPath), false, "no model run started on the wrong store");
	assert.deepEqual(waitingFolders(waitingDir), ["fallback"], "the conversation stays kept");

	const record = readWaitingRecord(waitingDir, "fallback");
	const expectedMessage = `bd where resolved ${join(realpathSync(projectDir), ".beads")} instead of the captured store ${missingStore}`;

	assert.equal(record.lastError, expectedMessage, "the record names the store bd resolved and the captured store it replaced");
	assert.ok(record.firstFailureAt !== null && record.lastTriedAt !== null, "the fallback counted as a failed try");
	assert.ok(readFileSync(logPath, "utf8").includes(expectedMessage), "the log carries the same message");
});

void test("when bd does not answer in time, the record keeps what bd printed", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	mkdirSync(join(projectDir, ".beads"), { recursive: true });
	const printedPath = join(root, "bd-printed");

	// The check limit is shortened for this test; fake bd prints its message
	// and then does not answer, as a hung Dolt server does. The runner stops
	// it at the limit, but its printed message is the record's last error,
	// not the runner's timeout text.
	const { code } = await launchWithShortLimit({
		firstLimitMs: 300,
		launch: (limitMs) => runRunner({ BD_CAPTURE_STORE_CHECK_TIMEOUT_MS: limitMs, FAKE_BD_MEMORIES_HANG: "1", FAKE_BD_PRINTED: printedPath, FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" }),
		setUp: () => {
			seedWaiting(waitingDir, {
				beadsDir: join(projectDir, ".beads"),
				conversation: "CONV-HANGSTORE server accepts connections but never answers",
				name: "hangstore",
				projectFolder: projectDir,
				sessionFolder: projectDir,
			});
		},
		stoppedBeforeReporting: () => !existsSync(printedPath),
	});

	assert.equal(code, 0);
	assert.equal(existsSync(recordPath), false, "no model run started");
	assert.deepEqual(waitingFolders(waitingDir), ["hangstore"], "the conversation stays kept");

	const record = readWaitingRecord(waitingDir, "hangstore");

	assert.equal(record.lastError, "Error: fake bd cannot reach the server", "the record holds what bd printed before it stopped answering");
	assert.ok(record.firstFailureAt !== null && record.lastTriedAt !== null, "the timed-out check counted as a failed try");
});

void test("a Beads password set by the launching session reaches the bd memories check and the model run, and stands in neither record nor log", async (t) => {
	const { logPath, projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const ownBeadsDir = join(projectDir, ".beads");
	const otherBeadsDir = join(root, "other-project", ".beads");
	const rightPassword = "launch-right-password-7391";
	const wrongPassword = "launch-wrong-password-4582";

	mkdirSync(ownBeadsDir, { recursive: true });
	mkdirSync(otherBeadsDir, { recursive: true });
	seedWaiting(waitingDir, {
		beadsDir: ownBeadsDir,
		beadsEnv: { BEADS_DOLT_SERVER_DATABASE: "own-db" },
		conversation: "CONV-PASSWORD a waiting conversation whose store needs a password",
		name: "passwordstore",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});

	// Fake bd memories opens the store only for the right password. A wrong
	// one therefore fails the check alone: no model starts, and the try fails.
	const wrongLaunch = await runRunner({
		BEADS_DIR: otherBeadsDir,
		BEADS_DOLT_PASSWORD: wrongPassword,
		FAKE_BD_EXPECT_PASSWORD: rightPassword,
		FAKE_FAIL_ALL: "0",
		FAKE_FAIL_MODEL: "",
	});

	assert.equal(wrongLaunch.code, 0);
	assert.equal(existsSync(recordPath), false, "a wrong password started no model run");

	const afterWrong = readWaitingRecord(waitingDir, "passwordstore");

	assert.equal(afterWrong.lastError, "Error: fake bd cannot open the store: password authentication failed", "the record holds bd's message for the wrong password");
	assert.ok(afterWrong.firstFailureAt !== null && afterWrong.lastTriedAt !== null, "the wrong password counted as a failed try");
	assert.equal(readFileSync(join(waitingDir, "passwordstore", "record.json"), "utf8").includes(wrongPassword), false, "the record holds no wrong password value");

	// The right password, set by the session launching this runner, reaches
	// the check (fake bd opens only for it) and both model runs. The models
	// fail, so the conversation stays kept and its record can be checked.
	const rightLaunch = await runRunner({
		BEADS_DIR: otherBeadsDir,
		BEADS_DOLT_PASSWORD: rightPassword,
		FAKE_BD_EXPECT_PASSWORD: rightPassword,
		FAKE_FAIL_ALL: "1",
		FAKE_FAIL_MODEL: "",
	});

	assert.equal(rightLaunch.code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 2, "the check passed with the launching password and both models were tried");

	const expectedEnv = { BEADS_DIR: ownBeadsDir, BEADS_DOLT_PASSWORD: rightPassword, BEADS_DOLT_SERVER_DATABASE: "own-db" };

	assert.deepEqual(records[0].beadsEnv, expectedEnv, "the first model run got the launching password with the captured settings");
	assert.deepEqual(records[1].beadsEnv, expectedEnv, "the backup model run got the launching password with the captured settings");
	assert.deepEqual(waitingFolders(waitingDir), ["passwordstore"], "the conversation stays kept after its failed model runs");
	assert.equal(readFileSync(join(waitingDir, "passwordstore", "record.json"), "utf8").includes(rightPassword), false, "the record holds no password value");

	const log = readFileSync(logPath, "utf8");

	assert.equal(log.includes(rightPassword), false, "the log holds no password value");
	assert.equal(log.includes(wrongPassword), false, "the log holds no wrong password value");

	// A model whose closing text quotes its environment would put the
	// password in its output, which the runner writes to the log and keeps
	// the last line of in the record. The stand-in pi prints it in two
	// writes, the second once the first is in the log, so no single chunk
	// holds it whole; neither place may hold it afterwards, in whole or in
	// halves joined across chunks.
	const printingLaunch = await runRunner({
		BEADS_DIR: otherBeadsDir,
		BEADS_DOLT_PASSWORD: rightPassword,
		FAKE_BD_EXPECT_PASSWORD: rightPassword,
		FAKE_FAIL_ALL: "1",
		FAKE_FAIL_MODEL: "",
		FAKE_PRINT_BEADS_PASSWORD: "1",
	});

	assert.equal(printingLaunch.code, 0);
	assert.equal(readRecords(recordPath).length, 4, "both models were tried again and each printed the password");

	const printingRecordText = readFileSync(join(waitingDir, "passwordstore", "record.json"), "utf8");
	const printingLog = readFileSync(logPath, "utf8");

	assert.equal(printingRecordText.includes(rightPassword), false, "the record holds no password value the model printed");
	assert.equal(printingLog.includes(rightPassword), false, "the log holds no password value the model printed, split across chunks or whole");
	assert.ok(printingLog.includes("[redacted]"), "the log shows the printed password was redacted");
	assert.ok(readWaitingRecord(waitingDir, "passwordstore").lastError?.includes("[redacted]"), "the record's last error shows the printed password was redacted");
});

void test("with neither an OpenCode Go sign-in nor the Muse add-on, nothing is stored and no run starts", async (t) => {
	const { logPath, projectDir, recordPath, sessionStart, shutdown, waitingDir } = setup(t, { failModel: "", withAddon: false, withOpenCodeGo: false });

	await shutdown(longConversation, true);

	// The log header is written synchronously when a conversation is stored, so
	// its absence when shutdown returns proves nothing was stored.
	assert.equal(existsSync(logPath), false);
	assert.equal(existsSync(waitingDir), false);

	await sessionStart(projectDir);
	await sleep(600);

	assert.equal(existsSync(recordPath), false, "no model run started");
	assert.equal(existsSync(waitingDir), false, "nothing was stored");
	assert.equal(existsSync(logPath), false, "nothing was logged");
});

void test("starts no run for a conversation under 1,500 characters", async (t) => {
	const { logPath, recordPath, shutdown, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	await shutdown("a short conversation", true);

	// The log header is written synchronously before any run is spawned, so its
	// absence when shutdown returns proves no run was started (a record check
	// alone would pass before a detached run had written anything).
	assert.equal(existsSync(logPath), false);
	await sleep(400);
	assert.equal(existsSync(recordPath), false);
	assert.equal(existsSync(waitingDir), false);
});

void test("starts no run in a folder without Beads", async (t) => {
	const { logPath, recordPath, shutdown, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	await shutdown(longConversation, false);

	assert.equal(existsSync(logPath), false);
	await sleep(400);
	assert.equal(existsSync(recordPath), false);
	assert.equal(existsSync(waitingDir), false);
});

void test("marks the session as captured before compaction only once its conversation is stored", async (t) => {
	const { agentDir, appends, beforeCompact, recordPath, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	await beforeCompact(longConversation, true);

	assert.deepEqual(appends, [{ customType: "bd-capture", through: "m1" }]);
	await waitUntil("the stored conversation was removed after its successful run", () => waitingFolders(waitingDir).length === 0 && existsSync(recordPath) && isRunnerFinished(agentDir));
});

void test("marks nothing before compaction when storing the conversation fails", async (t) => {
	const { agentDir, appends, beforeCompact, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	chmodSync(agentDir, 0o500);

	try {
		await beforeCompact(longConversation, true);
	} finally {
		chmodSync(agentDir, 0o700);
	}

	assert.deepEqual(appends, []);
	assert.equal(existsSync(waitingDir), false);
});

void test("the runner tries never-tried conversations first, then the one tried longest ago, and stops after two failures in a row", async (t) => {
	const { projectDir, recordPath, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { capturedAt: "2026-01-07T00:00:00.000Z", conversation: "CONV-N1 never tried, saves fine", name: "n1", projectFolder: projectDir, sessionFolder: projectDir });
	seedWaiting(waitingDir, {
		capturedAt: "2026-01-01T00:00:00.000Z",
		conversation: "CONV-T1 __fail__ tried longest ago",
		firstFailureAt: "2026-01-02T00:00:00.000Z",
		lastError: "earlier failure",
		lastTriedAt: "2026-01-02T00:00:00.000Z",
		name: "t1",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});
	seedWaiting(waitingDir, { conversation: "CONV-T2 tried next, saves fine", lastTriedAt: "2026-01-03T00:00:00.000Z", name: "t2", projectFolder: projectDir, sessionFolder: projectDir });
	seedWaiting(waitingDir, { conversation: "CONV-T3 __fail__", lastTriedAt: "2026-01-04T00:00:00.000Z", name: "t3", projectFolder: projectDir, sessionFolder: projectDir });
	seedWaiting(waitingDir, { conversation: "CONV-T4 __fail__", lastTriedAt: "2026-01-05T00:00:00.000Z", name: "t4", projectFolder: projectDir, sessionFolder: projectDir });
	seedWaiting(waitingDir, { conversation: "CONV-T5 __fail__ never reached", lastTriedAt: "2026-01-06T00:00:00.000Z", name: "t5", projectFolder: projectDir, sessionFolder: projectDir });

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	const triedTokens = records
		.filter((record) => record.model === PRIMARY_MODEL)
		.map((record) => ["CONV-N1", "CONV-T1", "CONV-T2", "CONV-T3", "CONV-T4", "CONV-T5"].find((token) => record.conversation?.includes(token)) ?? "unknown");

	assert.deepEqual(triedTokens, ["CONV-N1", "CONV-T1", "CONV-T2", "CONV-T3", "CONV-T4"]);
	assert.deepEqual(waitingFolders(waitingDir).sort(), ["t1", "t3", "t4", "t5"]);

	const t1Record = readWaitingRecord(waitingDir, "t1");
	const t5Record = readWaitingRecord(waitingDir, "t5");

	assert.equal(t1Record.firstFailureAt, "2026-01-02T00:00:00.000Z", "a later failure keeps the first failure time");
	assert.ok(t1Record.lastTriedAt !== null && t1Record.lastTriedAt > "2026-01-02T00:00:00.000Z", "the retry updated the last try");
	assert.equal(t5Record.lastTriedAt, "2026-01-06T00:00:00.000Z", "the runner stopped before the fifth conversation");
});

void test("two launches at once leave one runner working", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-SLOW takes a moment", name: "slow", projectFolder: projectDir, sessionFolder: projectDir });

	const [first, second] = await launchTwoAtOnce(runRunner, recordPath, join(root, "release"));

	assert.equal(first.code, 0);
	assert.equal(second.code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 1, "only one runner started a model run");
	assert.deepEqual(waitingFolders(waitingDir), [], "the one runner removed the kept conversation");
});

void test("a conversation stored while the runner is working is tried by that same launch", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-FIRST takes a moment", name: "first", projectFolder: projectDir, sessionFolder: projectDir });

	const releasePath = join(root, "release");
	const running = runRunner({ FAKE_RELEASE: releasePath });

	await waitUntil("the runner started its first try", () => tryReadRecords(recordPath).length === 1);
	seedWaiting(waitingDir, { conversation: "CONV-SECOND stored mid-run", name: "second", projectFolder: projectDir, sessionFolder: projectDir });
	writeFileSync(releasePath, "");

	const { code } = await running;

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 2, "the working runner also tried the conversation stored during its run");
	assert.deepEqual(waitingFolders(waitingDir), []);
});

void test("a never-tried conversation stored while tried ones wait is taken next, before the rest of the backlog", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-T1 tried longest ago", lastTriedAt: "2026-01-02T00:00:00.000Z", name: "t1", projectFolder: projectDir, sessionFolder: projectDir });
	seedWaiting(waitingDir, { conversation: "CONV-T2 tried next", lastTriedAt: "2026-01-03T00:00:00.000Z", name: "t2", projectFolder: projectDir, sessionFolder: projectDir });
	seedWaiting(waitingDir, { conversation: "CONV-T3 tried last", lastTriedAt: "2026-01-04T00:00:00.000Z", name: "t3", projectFolder: projectDir, sessionFolder: projectDir });

	const releasePath = join(root, "release");
	const first = runRunner({ FAKE_RELEASE: releasePath });

	await waitUntil("the runner started its first try", () => tryReadRecords(recordPath).length === 1);
	seedWaiting(waitingDir, { conversation: "CONV-NEW never tried, stored mid-run", name: "new", projectFolder: projectDir, sessionFolder: projectDir });

	// A second launch, as the capture that stored NEW would make: it finds the
	// lock held, so the working runner itself must take NEW next.
	const secondResult = await runRunner({ FAKE_RELEASE: releasePath });

	writeFileSync(releasePath, "");

	const firstResult = await first;

	assert.equal(firstResult.code, 0);
	assert.equal(secondResult.code, 0);

	const records = readRecords(recordPath);

	const triedTokens = records
		.filter((record) => record.model === PRIMARY_MODEL)
		.map((record) => ["CONV-T1", "CONV-T2", "CONV-T3", "CONV-NEW"].find((token) => record.conversation?.includes(token)) ?? "unknown");

	assert.deepEqual(triedTokens, ["CONV-T1", "CONV-NEW", "CONV-T2", "CONV-T3"]);
	assert.deepEqual(waitingFolders(waitingDir), []);
});

void test("a try stopped at the time limit leaves no shell command running to write later", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const pidsPath = join(root, "child-pids");

	const { code } = await launchWithShortLimit({
		firstLimitMs: 400,
		launch: (limitMs) => runRunner({ BD_CAPTURE_TIMEOUT_MS: limitMs, FAKE_CHILD_PIDS: pidsPath, FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" }),
		setUp: () => {
			killAll(readPids(pidsPath));
			rmSync(recordPath, { force: true });
			rmSync(pidsPath, { force: true });
			seedWaiting(waitingDir, { conversation: "CONV-CHILD __hang__ __spawn_child__ hangs with a child command", name: "child", projectFolder: projectDir, sessionFolder: projectDir });
		},
		stoppedBeforeReporting: () => waitingFolders(waitingDir).length === 1 && tryReadRecords(recordPath).length < 2,
	});

	const pids = readPids(pidsPath);

	try {
		assert.equal(code, 0);
		assert.equal(pids.length, 2, "each model run started a child command");
		await waitUntil("no leftover command is running after the try was stopped", () => !pids.some(isProcessThere));
	} finally {
		killAll(pids);
	}

	const record = readWaitingRecord(waitingDir, "child");

	assert.ok(record.lastError?.includes("timed out"), "the stopped try counts as failed");
	assert.equal(readRecords(recordPath).length, 2, "both models were tried");
});

void test("two launches on a leftover lock leave one runner working", async (t) => {
	const { agentDir, projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-STALELOCK takes a moment", name: "stalelock", projectFolder: projectDir, sessionFolder: projectDir });

	const deadPid: number = await new Promise((resolve) => {
		const child = spawn(process.execPath, ["-e", ""]);

		child.on("close", () => resolve(child.pid ?? 0));
	});

	writeFileSync(join(agentDir, "bd-capture-runner.lock"), `${deadPid}\n`);

	const [first, second] = await launchTwoAtOnce(runRunner, recordPath, join(root, "release"));

	assert.equal(first.code, 0);
	assert.equal(second.code, 0);
	assert.equal(readRecords(recordPath).length, 1, "only one runner took over the leftover lock and worked");
	assert.deepEqual(waitingFolders(waitingDir), []);
});

void test("a leftover lock naming a live process that is not a runner does not stop the saving", async (t) => {
	const { agentDir, projectDir, recordPath, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-REUSED-PID a waiting conversation to save", name: "reused", projectFolder: projectDir, sessionFolder: projectDir });

	// The pid a killed runner left in its lock now belongs to a sleep: the
	// runner must see that the live holder is no runner and take the lock over.
	const sleeper = spawn("sleep", ["600"]);

	assert.ok(sleeper.pid !== undefined, "sleep started");
	t.after(() => {
		sleeper.kill("SIGKILL");
	});
	writeFileSync(join(agentDir, "bd-capture-runner.lock"), `${sleeper.pid}\n`);

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 1, "the launched runner tried the waiting conversation");
	assert.equal(records[0].model, PRIMARY_MODEL);
	assert.deepEqual(waitingFolders(waitingDir), [], "the successful run removed the kept conversation");
	assert.equal(existsSync(join(agentDir, "bd-capture-runner.lock")), false, "the runner released its taken-over lock");
});

void test("a leftover lock naming a live program that only mentions the runner does not stop the saving", async (t) => {
	const { agentDir, projectDir, recordPath, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-MENTION a waiting conversation to save", name: "mention", projectFolder: projectDir, sessionFolder: projectDir });

	// A live node process whose command line mentions the runner's file name
	// as a plain argument (an editor with the file open does the same) is no
	// runner: the runner is not its script argument and its file name is
	// not followed by --agent-dir.
	const mentioner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)", RUNNER_PATH]);

	assert.ok(mentioner.pid !== undefined, "mentioner started");
	t.after(() => {
		mentioner.kill("SIGKILL");
	});
	writeFileSync(join(agentDir, "bd-capture-runner.lock"), `${mentioner.pid}\n`);

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);
	assert.equal(readRecords(recordPath).length, 1, "the launched runner tried the waiting conversation");
	assert.deepEqual(waitingFolders(waitingDir), [], "the successful run removed the kept conversation");
});

void test("a leftover lock naming the launched runner's own pid does not stop the saving", async (t) => {
	const { agentDir, fakePiPath, projectDir, recordPath, root, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-OWNPID a waiting conversation to save", name: "ownpid", projectFolder: projectDir, sessionFolder: projectDir });

	// The wrapper shell writes its own pid into the lock, then execs the
	// runner under that same pid: the system giving a dead runner's number
	// to the next runner, as on a restarted machine whose numbers start
	// again from the same low values.
	const lockPath = join(agentDir, "bd-capture-runner.lock");
	const wrapperPath = join(root, "own-pid-runner.sh");

	writeFileSync(
		wrapperPath,
		`#!/bin/sh
printf "%s\\n" "$$" > "$BD_CAPTURE_TEST_LOCK"
exec "$BD_CAPTURE_TEST_NODE" "$BD_CAPTURE_TEST_RUNNER" --agent-dir "$BD_CAPTURE_TEST_AGENT" --models "$BD_CAPTURE_TEST_MODELS" --pi-node "$BD_CAPTURE_TEST_NODE" --pi-entry "$BD_CAPTURE_TEST_PI"
`,
	);
	chmodSync(wrapperPath, 0o755);

	const child = spawn(wrapperPath, [], {
		env: {
			...process.env,
			BD_CAPTURE_TEST_AGENT: agentDir,
			BD_CAPTURE_TEST_LOCK: lockPath,
			BD_CAPTURE_TEST_MODELS: JSON.stringify([PRIMARY_MODEL, BACKUP_MODEL]),
			BD_CAPTURE_TEST_NODE: process.execPath,
			BD_CAPTURE_TEST_PI: fakePiPath,
			BD_CAPTURE_TEST_RUNNER: RUNNER_PATH,
		},
		stdio: "ignore",
	});

	const code: number | null = await new Promise((resolve) => {
		child.on("close", (closeCode) => resolve(closeCode));
		child.on("error", () => resolve(null));
	});

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 1, "the launched runner tried the waiting conversation");
	assert.equal(records[0].model, PRIMARY_MODEL);
	assert.deepEqual(waitingFolders(waitingDir), [], "the successful run removed the kept conversation");
	assert.equal(existsSync(lockPath), false, "the runner released the lock it took over");
});

void test("while a runner works on one long try, a second launch starts no model run and leaves the lock in place", async (t) => {
	const { agentDir, projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-LONGTRY takes a while", name: "longtry", projectFolder: projectDir, sessionFolder: projectDir });

	const lockPath = join(agentDir, "bd-capture-runner.lock");
	const releasePath = join(root, "release");
	const first = runRunner({ FAKE_RELEASE: releasePath });

	await waitUntil("the first runner started its long try", () => tryReadRecords(recordPath).length === 1);

	const lockWhileWorking = readFileSync(lockPath, "utf8");
	const second = await runRunner({ FAKE_RELEASE: releasePath });

	assert.equal(second.code, 0);
	assert.equal(tryReadRecords(recordPath).length, 1, "the second launch started no model run");
	assert.equal(readFileSync(lockPath, "utf8"), lockWhileWorking, "the second launch left the working runner's lock exactly as it was");
	assert.ok(Number.parseInt(lockWhileWorking.trim(), 10) > 0, "the lock still names the working runner");

	writeFileSync(releasePath, "");

	const { code } = await first;

	assert.equal(code, 0);
	assert.equal(readRecords(recordPath).length, 1, "only the first runner ran a model");
	assert.deepEqual(waitingFolders(waitingDir), []);
	assert.equal(existsSync(lockPath), false, "the first runner released the lock when it finished");
});

void test("a second launch spelling the same agent folder with a trailing slash starts no model run", async (t) => {
	const { agentDir, projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-SLASH takes a while", name: "slash", projectFolder: projectDir, sessionFolder: projectDir });

	const lockPath = join(agentDir, "bd-capture-runner.lock");
	const releasePath = join(root, "release");
	const first = runRunner({ FAKE_RELEASE: releasePath });

	await waitUntil("the first runner started its long try", () => tryReadRecords(recordPath).length === 1);

	const lockWhileWorking = readFileSync(lockPath, "utf8");
	const second = await runRunner({ FAKE_RELEASE: releasePath }, RUNNER_PATH, { agentDir: `${agentDir}/` });

	assert.equal(second.code, 0);
	assert.equal(tryReadRecords(recordPath).length, 1, "the second launch, spelling the folder with a trailing slash, started no model run");
	assert.equal(readFileSync(lockPath, "utf8"), lockWhileWorking, "the second launch left the working runner's lock exactly as it was");

	writeFileSync(releasePath, "");

	const { code } = await first;

	assert.equal(code, 0);
	assert.equal(readRecords(recordPath).length, 1, "only the first runner ran a model");
	assert.deepEqual(waitingFolders(waitingDir), []);
	assert.equal(existsSync(lockPath), false, "the first runner released the lock when it finished");
});

void test("a second launch for a non-ASCII agent folder with no UTF-8 locale starts no model run", async (t) => {
	const { projectDir, recordPath, root, runRunner } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const customAgent = join(root, "agent-jos\u00e9");
	const customWaiting = join(customAgent, "bd-capture-waiting");

	mkdirSync(customAgent, { recursive: true });
	writeFileSync(join(customAgent, "auth.json"), JSON.stringify({ "opencode-go": { key: "test-key", type: "api_key" } }));
	seedWaiting(customWaiting, { conversation: "CONV-ACCENT takes a while", name: "accent", projectFolder: projectDir, sessionFolder: projectDir });

	const lockPath = join(customAgent, "bd-capture-runner.lock");
	const releasePath = join(root, "release");
	const launchEnv = { FAKE_RELEASE: releasePath };
	const options = { agentDir: customAgent, removeEnv: ["LANG", "LC_ALL", "LC_CTYPE"] };
	const first = runRunner(launchEnv, RUNNER_PATH, options);

	await waitUntil("the first runner started its long try", () => tryReadRecords(recordPath).length === 1);

	const lockWhileWorking = readFileSync(lockPath, "utf8");
	const second = await runRunner(launchEnv, RUNNER_PATH, options);

	assert.equal(second.code, 0);
	assert.equal(tryReadRecords(recordPath).length, 1, "the second launch started no model run");
	assert.equal(readFileSync(lockPath, "utf8"), lockWhileWorking, "the second launch left the working runner's lock exactly as it was");

	writeFileSync(releasePath, "");

	const { code } = await first;

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 1, "only the first runner ran a model");
	assert.equal(records[0].model, PRIMARY_MODEL);
	assert.deepEqual(waitingFolders(customWaiting), []);
	assert.equal(existsSync(lockPath), false, "the first runner released the lock when it finished");
});

void test("a kept folder whose record cannot be read is left in place and named in the log, and an old staging folder is removed", async (t) => {
	const { logPath, projectDir, recordPath, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const corrupt = join(waitingDir, "corrupt");

	mkdirSync(corrupt, { recursive: true });
	writeFileSync(join(corrupt, "conversation.md"), "CONV-CORRUPT unreadable record");
	writeFileSync(join(corrupt, "record.json"), "{ not json");

	const staging = join(waitingDir, ".staging-old");

	mkdirSync(staging, { recursive: true });
	writeFileSync(join(staging, "conversation.md"), "half-stored");

	const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);

	utimesSync(staging, twoDaysAgo, twoDaysAgo);

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);
	assert.equal(existsSync(recordPath), false, "no model run started");
	assert.ok(existsSync(join(corrupt, "conversation.md")), "the unreadable kept conversation was left in place");
	assert.equal(existsSync(staging), false, "the old staging folder was removed");

	const log = readFileSync(logPath, "utf8");

	assert.ok(log.includes("corrupt"), "the log names the skipped kept folder");
	assert.ok(log.includes(".staging-old"), "the log names the removed staging folder");
	assert.ok(projectDir.length > 0, "project folder fixture exists");
});

void test("a try that hangs is stopped at the time limit and counts as failed", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const selfEndedPath = join(root, "self-ended");

	const { code } = await launchWithShortLimit({
		firstLimitMs: 300,
		launch: (limitMs) => runRunner({ BD_CAPTURE_TIMEOUT_MS: limitMs, FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "", FAKE_SELF_ENDED: selfEndedPath }),
		setUp: () => {
			rmSync(recordPath, { force: true });
			seedWaiting(waitingDir, { conversation: "CONV-HANG __hang__ __ignore_term__ never finishes", name: "hang", projectFolder: projectDir, sessionFolder: projectDir });
		},
		stoppedBeforeReporting: () => waitingFolders(waitingDir).length === 1 && tryReadRecords(recordPath).length < 2,
	});

	assert.equal(code, 0);
	assert.equal(existsSync(selfEndedPath), false, "the runner stopped each hanging run rather than wait for it to end");

	const records = readRecords(recordPath);
	const record = readWaitingRecord(waitingDir, "hang");

	assert.equal(records.length, 2, "both models were tried and each was stopped");
	assert.ok(record.lastTriedAt !== null, "the hanging try counts as tried");
	assert.ok(record.firstFailureAt !== null, "the hanging try counts as a first failure");
	assert.ok(record.lastError?.includes("timed out"), "the last error says the try timed out");
});

void test("a model run that exits leaving a command holding its output does not hold the runner", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-LEAVE __leave_child__ exits at once, leaving a command behind", name: "leave", projectFolder: projectDir, sessionFolder: projectDir });

	const pidsPath = join(root, "child-pids");
	const { code } = await runRunner({ FAKE_CHILD_PIDS: pidsPath, FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });
	const pids = readPids(pidsPath);

	try {
		assert.equal(code, 0);
		assert.equal(pids.length, 1, "the run left one command behind");
		assert.ok(pids.every(isProcessThere), "the runner settled while the command still held the run's output");
	} finally {
		killAll(pids);
	}

	const records = readRecords(recordPath);

	assert.equal(records.length, 1, "the exited run counted as saved and no backup ran");
	assert.deepEqual(waitingFolders(waitingDir), []);
});

void test("when the session folder is gone the run works in the project's main folder", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { conversation: "CONV-MOVED session folder is gone", name: "moved", projectFolder: projectDir, sessionFolder: join(root, "gone-session") });

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);

	const records = readRecords(recordPath);

	assert.equal(records.length, 1);
	assert.equal(records[0].cwd, realpathSync(projectDir));
	assert.deepEqual(waitingFolders(waitingDir), [], "the successful run removed the kept conversation");
});

void test("when both folders are gone the conversation is removed with a line in the log", async (t) => {
	const { logPath, projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const goneSession = join(root, "gone-session");
	const goneProject = join(root, "gone-project");

	seedWaiting(waitingDir, { conversation: "CONV-LOST nowhere left to save", name: "lost", projectFolder: goneProject, sessionFolder: goneSession });

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);
	assert.equal(existsSync(recordPath), false, "no model run started");
	assert.deepEqual(waitingFolders(waitingDir), [], "the kept conversation was removed");

	const log = readFileSync(logPath, "utf8");

	assert.ok(log.includes("conversation removed"), "the log says the conversation was removed");
	assert.ok(log.includes(goneSession), "the log line names the gone session folder");
	assert.ok(projectDir.length > 0, "project folder fixture exists");
});

void test("the runner starts from inside node_modules, where node refuses to strip types", async (t) => {
	const { projectDir, recordPath, root, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const packageDir = join(root, "node_modules", "pi-beads");

	mkdirSync(join(packageDir, "runner"), { recursive: true });
	copyFileSync(RUNNER_PATH, join(packageDir, "runner", "bd-capture-runner.mjs"));
	copyFileSync(SHARED_PATH, join(packageDir, "bd-capture-shared.mjs"));
	seedWaiting(waitingDir, { conversation: "CONV-NODEMODULES installed copy", name: "nodemodules", projectFolder: projectDir, sessionFolder: projectDir });

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" }, join(packageDir, "runner", "bd-capture-runner.mjs"));

	assert.equal(code, 0);
	assert.equal(readRecords(recordPath).length, 1, "the installed copy ran the conversation");
	assert.deepEqual(waitingFolders(waitingDir), [], "the installed copy removed the kept conversation");
});

void test("the runner starts nothing when neither sign-in is present", async (t) => {
	const { projectDir, recordPath, runRunner, waitingDir } = setup(t, { failModel: "", withAddon: false, withOpenCodeGo: false });

	seedWaiting(waitingDir, { conversation: "CONV-NOPROVIDER nothing can read this", name: "noprov", projectFolder: projectDir, sessionFolder: projectDir });

	const { code } = await runRunner({ FAKE_FAIL_ALL: "0", FAKE_FAIL_MODEL: "" });

	assert.equal(code, 0);
	assert.equal(existsSync(recordPath), false, "no model run started");

	const record = readWaitingRecord(waitingDir, "noprov");

	assert.equal(record.lastTriedAt, null, "the kept conversation was not tried");
});

void test("a first failure 25 hours old brings one hidden warning with the first prompt, in any folder, naming when it began, how many wait, the last error and the log, and asking for it to be passed on", async (t) => {
	const { logPath, projectDir, root, sameSessionPrompts, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	const oldestFailure = hoursAgo(30);
	const newerFailure = hoursAgo(25);

	seedWaiting(waitingDir, {
		conversation: "CONV-OLDEST failed longest ago and still waits",
		firstFailureAt: oldestFailure,
		lastError: "older error text from the oldest conversation",
		lastTriedAt: hoursAgo(3),
		name: "oldest",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});
	seedWaiting(waitingDir, {
		conversation: "CONV-NEWER failed a day ago and still waits",
		firstFailureAt: newerFailure,
		lastError: "newest error text from the most recent try",
		lastTriedAt: hoursAgo(1),
		name: "newer",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});
	seedWaiting(waitingDir, { capturedAt: hoursAgo(48), conversation: "CONV-QUEUED queued two days ago and never tried", name: "queued", projectFolder: projectDir, sessionFolder: projectDir });

	const elsewhere = join(root, "elsewhere");

	mkdirSync(elsewhere, { recursive: true });

	const [first, second] = await sameSessionPrompts(elsewhere);

	assert.ok(first, "the first prompt of the session carries the warning");
	assert.equal(first.display, false, "the warning is hidden");
	assert.equal(first.customType, "bd-capture-warning");
	assert.ok(first.content.includes(oldestFailure), "the warning names since when the failures began");
	assert.ok(first.content.includes("2 conversations have waited more than a day"), "the warning names how many conversations have waited a full day");
	assert.ok(first.content.includes("newest error text from the most recent try"), "the warning names the last error recorded");
	assert.ok(first.content.includes(logPath), "the warning names the log's path");
	assert.ok(first.content.includes("agent that looks after the pi-beads add-on"), "the warning asks for it to be passed to the agent that looks after the pi-beads add-on");
	assert.ok(first.content.includes("only when the repair needs him"), "the warning asks for the person to be told only when the repair needs him");
	assert.ok(first.content.includes("signing in again"), "the warning gives signing in again as such a repair");
	assert.equal(second, undefined, "a later prompt in the same session carries no second warning");
});

void test("no warning when the first failure is 23 hours old, and no warning is spent on it", async (t) => {
	const { firstPrompt, projectDir, waitingDir, warningMarkerPath } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, {
		conversation: "CONV-RECENT failed less than a day ago",
		firstFailureAt: hoursAgo(23),
		lastError: "recent failure error text",
		lastTriedAt: hoursAgo(1),
		name: "recent",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});

	assert.equal(await firstPrompt(projectDir), undefined, "a shorter outage stays silent");
	assert.equal(existsSync(warningMarkerPath), false, "no once-a-day warning was spent on a failure under a day old");
});

void test("no warning for a conversation queued two days ago that has never failed", async (t) => {
	const { firstPrompt, projectDir, waitingDir } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, { capturedAt: hoursAgo(48), conversation: "CONV-QUEUEDONLY queued two days ago, never tried", name: "queuedonly", projectFolder: projectDir, sessionFolder: projectDir });

	assert.equal(await firstPrompt(projectDir), undefined, "a merely queued conversation never counts");
});

void test("a second session within 24 hours of a warning gets none, and one after 24 hours does", async (t) => {
	const { firstPrompt, projectDir, waitingDir, warningMarkerPath } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, {
		conversation: "CONV-STALE first failed a day ago",
		firstFailureAt: hoursAgo(25),
		lastError: "stale failure error text",
		lastTriedAt: hoursAgo(2),
		name: "stale",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});

	const firstWarning = await firstPrompt(projectDir);

	assert.ok(firstWarning?.content.includes("1 conversation has waited more than a day"), "the first session is told, naming the one waiting conversation");
	assert.equal(await firstPrompt(projectDir), undefined, "a second session within 24 hours is not told");

	writeFileSync(warningMarkerPath, `${hoursAgo(25)}\n`);

	assert.ok(await firstPrompt(projectDir), "a session after 24 hours is told again");
	assert.equal(await firstPrompt(projectDir), undefined, "that warning starts another quiet day");
});

void test("of two sessions starting at once only one is told, round after round, with no marker and with an expired marker", async (t) => {
	const { projectDir, root, waitingDir, warningMarkerPath } = setup(t, { failModel: "", withAddon: true, withOpenCodeGo: true });

	seedWaiting(waitingDir, {
		conversation: "CONV-RACE first failed a day ago as two sessions open",
		firstFailureAt: hoursAgo(25),
		lastError: "racing failure error text",
		lastTriedAt: hoursAgo(2),
		name: "race",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});

	const driverPath = join(root, "warning-driver.mjs");

	writeFileSync(driverPath, warningDriverSource);

	// Each round releases two whole processes at the same moment, so a claim
	// that reads the marker and only then writes it lets both through while
	// this one, linking the marker into place, lets one. Twelve rounds a
	// scenario: a read-then-write claim would have to win every race by luck.
	const ROUNDS = 12;

	for (const [label, expired] of [["missing marker", false], ["expired marker", true]] as const) {
		for (let round = 0; round < ROUNDS; round++) {
			if (expired) {
				writeFileSync(warningMarkerPath, `${hoursAgo(25)}\n`);
			} else {
				rmSync(warningMarkerPath, { force: true });
			}

			const roundDir = join(root, `race-${round}-${expired ? "expired" : "missing"}`);
			const readyDir = join(roundDir, "ready");
			const goFile = join(roundDir, "go");

			mkdirSync(readyDir, { recursive: true });

			const launch = (): Promise<{ code: number | null; err: string; out: string }> => {
				const child = spawn(process.execPath, [driverPath], {
					cwd: projectDir,
					env: { ...process.env, GO_FILE: goFile, READY_DIR: readyDir },
					stdio: ["ignore", "pipe", "pipe"],
				});

				let out = "";
				let err = "";

				child.stdout.on("data", (chunk: Buffer) => {
					out += chunk.toString();
				});
				child.stderr.on("data", (chunk: Buffer) => {
					err += chunk.toString();
				});

				return new Promise((resolve) => {
					child.on("close", (code) => resolve({ code, err, out }));
					child.on("error", () => resolve({ code: null, err, out }));
				});
			};

			const first = launch();
			const second = launch();

			await waitUntil(`${label} round ${round}: both sessions loaded and ready`, () => readdirSync(readyDir).length === 2);
			writeFileSync(goFile, "");

			const results = await Promise.all([first, second]);

			for (const result of results) {
				assert.equal(result.code, 0, `${label} round ${round}: session driver ran cleanly (${result.err})`);
			}

			const told = results.filter((result) => result.out.trim() === "told").length;
			const silent = results.filter((result) => result.out.trim() === "silent").length;

			assert.equal(told, 1, `${label} round ${round}: exactly one of the two sessions starting at once was told`);
			assert.equal(silent, 1, `${label} round ${round}: the other session was told nothing`);
		}
	}
});

void test("no warning on a Mac with neither sign-in, even with a stale failure waiting", async (t) => {
	const { firstPrompt, projectDir, waitingDir, warningMarkerPath } = setup(t, { failModel: "", withAddon: false, withOpenCodeGo: false });

	seedWaiting(waitingDir, {
		conversation: "CONV-NOSIGNIN first failed a day ago with nothing able to read it",
		firstFailureAt: hoursAgo(25),
		lastError: "unsigninable failure error text",
		lastTriedAt: hoursAgo(2),
		name: "nosignin",
		projectFolder: projectDir,
		sessionFolder: projectDir,
	});

	assert.equal(await firstPrompt(projectDir), undefined, "nothing can ever be saved here, so nobody is warned");
	assert.equal(existsSync(warningMarkerPath), false, "no warning was spent");
});
