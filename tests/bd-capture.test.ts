/**
 * bd-capture tests through the extension seam: a stand-in ExtensionAPI receives the
 * handlers, a stand-in pi command records its arguments, and a temporary agent
 * folder stands in for the person's real one. No test calls a real model.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import bdCapture from "../extensions/bd-capture.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PRIMARY_MODEL = "opencode-go/muse-ember-1.1:high";

const BACKUP_MODEL = "muse-sdk/muse-ember-1.1:high";

const MUSE_ADDON_FOLDER = "npm/node_modules/@pipod/pi-muse-subscription";

// One invocation of the stand-in pi command, as it recorded itself, including
// the content of the conversation file its prompt named (null if unreadable).
type RecordedRun = { args: Array<string>; conversation: string | null; contributor: string | null; model: string };

type ShutdownHandler = (
	event: { reason: "quit"; type: "session_shutdown" },
	ctx: { cwd: string; sessionManager: { getBranch: () => Array<unknown> } },
) => Promise<void>;

const fakePiSource = `import { appendFileSync, readFileSync } from "node:fs";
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
appendFileSync(process.env.FAKE_RECORD, JSON.stringify({ args, conversation, contributor: process.env.PI_MUSE_SDK_CONTRIBUTOR ?? null, model }) + "\\n");
process.stdout.write("fake pi run: " + model + "\\n");
process.exit(process.env.FAKE_FAIL_MODEL === model ? 1 : 0);
`;

const fakeBdSource = `#!/bin/sh
if [ "$1" = "where" ] && [ -d ".beads" ]; then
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

	if (!("args" in value) || !("conversation" in value) || !("contributor" in value) || !("model" in value)) {return false;}

	return (
		Array.isArray(value.args) &&
		value.args.every(isString) &&
		(value.conversation === null || typeof value.conversation === "string") &&
		(value.contributor === null || typeof value.contributor === "string") &&
		typeof value.model === "string"
	);
};

// The part of pi's extension interface the fake provides. bd-capture touches only
// these two members: it registers handlers with `on` and appends its capture
// marker with `appendEntry`.
type FakePi = {
	appendEntry: () => undefined;
	on: (event: string, handler: ShutdownHandler) => () => undefined;
};

// Narrows the fake to ExtensionAPI for the one call that expects it, on the
// members checked here. No other ExtensionAPI member is called on the fake.
const isExtensionAPI = (value: FakePi): value is ExtensionAPI => typeof value.appendEntry === "function" && typeof value.on === "function";

type Setup = {
	addonDir: string;
	logPath: string;
	recordPath: string;
	// Runs the extension's session_shutdown handler to completion of the launch.
	// Resolves without waiting for a detached run to finish, as a real shutdown would.
	shutdown: (conversation: string, withBeads: boolean) => Promise<void>;
	// Waits until a started capture has fully finished: the stand-in has recorded
	// a run and the capture folder (removed last by the detached shell) is gone.
	finishStartedCapture: () => Promise<Array<RecordedRun>>;
};

const setup = (t: TestContext, options: { withAddon: boolean; failModel: string }): Setup => {
	const root = mkdtempSync(join(tmpdir(), "bd-capture-test-"));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	const binDir = join(root, "bin");
	const addonDir = join(agentDir, MUSE_ADDON_FOLDER);
	const recordPath = join(root, "record.jsonl");
	const fakePiPath = join(root, "fake-pi.mjs");

	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });

	if (options.withAddon) {mkdirSync(addonDir, { recursive: true });}

	writeFileSync(fakePiPath, fakePiSource);
	writeFileSync(join(binDir, "bd"), fakeBdSource);
	chmodSync(join(binDir, "bd"), 0o755);

	const savedEnv = new Map<string, string | undefined>();

	for (const name of ["PI_CODING_AGENT_DIR", "PATH", "FAKE_RECORD", "FAKE_FAIL_MODEL", "PI_MUSE_SDK_CONTRIBUTOR"]) {
		savedEnv.set(name, process.env[name]);
	}

	const savedArgv1 = process.argv[1];

	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
	process.env.FAKE_RECORD = recordPath;
	process.env.FAKE_FAIL_MODEL = options.failModel;
	delete process.env.PI_MUSE_SDK_CONTRIBUTOR;
	// The command the extension launches is the pi it runs under: process.argv[1].
	process.argv[1] = fakePiPath;

	t.after(() => {
		for (const [name, value] of savedEnv) {
			if (value === undefined) {delete process.env[name];}
			else {process.env[name] = value;}
		}

		process.argv[1] = savedArgv1;
		rmSync(root, { force: true, recursive: true });
	});

	const handlers = new Map<string, ShutdownHandler>();

	const fakePi: FakePi = {
		appendEntry: () => undefined,
		on: (event: string, handler: ShutdownHandler) => {
			handlers.set(event, handler);

			return () => undefined;
		},
	};

	assert.ok(isExtensionAPI(fakePi), "fake provides the ExtensionAPI members bd-capture uses");
	bdCapture(fakePi);

	const shutdown = async (conversation: string, withBeads: boolean): Promise<void> => {
		if (withBeads) {
			mkdirSync(join(projectDir, ".beads"), { recursive: true });
		} else {
			rmSync(join(projectDir, ".beads"), { force: true, recursive: true });
		}

		const handler = handlers.get("session_shutdown");

		assert.ok(handler, "extension registers a session_shutdown handler");

		const branch = [
			{
				id: "m1",
				message: { content: [{ text: conversation, type: "text" }], role: "user" },
				parentId: null,
				timestamp: 0,
				type: "message",
			},
		];

		await handler(
			{ reason: "quit", type: "session_shutdown" },
			{ cwd: projectDir, sessionManager: { getBranch: () => branch } },
		);
	};

	const readRecords = (): Array<RecordedRun> => {
		const lines = readFileSync(recordPath, "utf8").trim().split("\n");

		const parsed: Array<unknown> = lines.map((line) => {
			const value: unknown = JSON.parse(line);

			return value;
		});

		const records = parsed.filter(isRecordedRun);

		assert.equal(records.length, lines.length, "stand-in pi recorded well-formed runs");

		return records;
	};

	// The capture is finished when this capture's own folder is gone: the detached
	// shell removes it last, after every run it is going to start. The folder is
	// named in the prompt the stand-in recorded, so other captures in the shared
	// temporary folder cannot hold this wait up.
	const finishStartedCapture = async (): Promise<Array<RecordedRun>> => {
		const deadline = Date.now() + 10_000;
		let records: Array<RecordedRun> = [];

		while (Date.now() < deadline) {
			if (existsSync(recordPath)) {
				try {
					records = readRecords();
				} catch {
					records = [];
				}

				const promptText = records[0]?.args.at(-1) ?? "";
				const folderStart = promptText.indexOf("/bd-capture-");

				if (records.length > 0 && folderStart < 0) {break;}

				if (folderStart >= 0) {
					const folderEnd = promptText.indexOf("/", folderStart + 1);
					const folderName = promptText.slice(folderStart + 1, folderEnd < 0 ? undefined : folderEnd);

					if (!existsSync(join(tmpdir(), folderName))) {break;}
				}
			}

			await sleep(10);
		}

		assert.ok(records.length > 0, "stand-in pi recorded at least one run");

		return records;
	};

	return { addonDir, finishStartedCapture, logPath: join(agentDir, "bd-capture.log"), recordPath, shutdown };
};

const longConversation = "A lasting lesson about this project: " + "the capture writes its conversation file before starting the model run. ".repeat(30);

void test("runs Muse Ember on OpenCode Go first and starts no backup when that run exits 0", async (t) => {
	const { finishStartedCapture, shutdown } = setup(t, { failModel: "", withAddon: true });

	await shutdown(longConversation, true);

	const records = await finishStartedCapture();

	assert.equal(records.length, 1);
	assert.equal(records[0].model, PRIMARY_MODEL);
	assert.deepEqual(records[0].args.slice(0, 8), ["-ne", "-ns", "-p", "--no-session", "--model", PRIMARY_MODEL, "--tools", "bash,read"]);
	assert.equal(records[0].args.includes("-e"), false);
});

void test("gives the same conversation to the Muse backup, with the Muse add-on and no training setting, when the first run exits 1", async (t) => {
	const { addonDir, finishStartedCapture, logPath, shutdown } = setup(t, { failModel: PRIMARY_MODEL, withAddon: true });

	await shutdown(longConversation, true);

	const records = await finishStartedCapture();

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

void test("starts no backup when there is no Muse add-on in the agent folder and the first run exits 1", async (t) => {
	const { finishStartedCapture, shutdown } = setup(t, { failModel: PRIMARY_MODEL, withAddon: false });

	await shutdown(longConversation, true);

	const records = await finishStartedCapture();

	assert.equal(records.length, 1);
	assert.equal(records[0].model, PRIMARY_MODEL);
});

void test("starts no run for a conversation under 1,500 characters", async (t) => {
	const { logPath, recordPath, shutdown } = setup(t, { failModel: "", withAddon: true });

	await shutdown("a short conversation", true);

	// The log header is written synchronously before any run is spawned, so its
	// absence when shutdown returns proves no run was started (a record check
	// alone would pass before a detached run had written anything).
	assert.equal(existsSync(logPath), false);
	assert.equal(existsSync(recordPath), false);
});

void test("starts no run in a folder without Beads", async (t) => {
	const { logPath, recordPath, shutdown } = setup(t, { failModel: "", withAddon: true });

	await shutdown(longConversation, false);

	assert.equal(existsSync(logPath), false);
	assert.equal(existsSync(recordPath), false);
});
