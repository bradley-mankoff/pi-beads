/**
 * The bd-capture runner: the one program that starts model runs on kept
 * conversations and removes them once their lessons are saved. It lives
 * outside extensions/ because pi loads everything there as an extension.
 * The extension launches it detached after storing a conversation and at
 * every session start, so a conversation whose runs failed is tried again
 * when a later session opens, in any folder.
 *
 * Interface: node bd-capture-runner.mjs --agent-dir <agent folder> --models
 * <JSON list of model names, in the order they are tried> --pi-node <node
 * command> --pi-entry <pi entry point>. The extension passes the model list
 * it owns (extensions/bd-capture.ts), so the names stand in one place only.
 * BD_CAPTURE_TIMEOUT_MS in the environment shortens the per-run time limit
 * (30 minutes by default); a run stopped at the limit counts as failed.
 *
 * Only one runner works at a time for each agent folder: a lock file holding
 * the working runner's pid keeps launched duplicates out, and a lock whose
 * pid is gone, or whose pid now names a program that is not a runner, is
 * taken over. The runner works through the kept conversations
 * one at a time, never-tried first (oldest captured first), then the one
 * tried longest ago. A successful run removes the conversation. A failed run
 * updates its record (first failure kept, last try, last error) and the
 * runner stops after two failures in a row, until the next launch, so one
 * conversation that always fails does not hold up the rest. When the
 * session's folder is gone the run works in the project's main folder; when
 * that is gone too the conversation is removed and the log says so. Each
 * run is pointed at the Beads store named at capture through BEADS_DIR in
 * its environment, with the other BEADS_* and BD_* settings recorded at capture
 * replayed and every such setting the launching session exported cleared,
 * so one runner serving every project cannot save a lesson in another
 * project's memories (or lose it where the launcher's settings name no
 * store for this folder). A password is never recorded or replayed, so a
 * store that needs one cannot be reached by a retry and the conversation
 * stays kept until one can be saved. Each run's output goes to bd-capture.log
 * in the agent folder, as before.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { beadsEnvForRun, hasAnyCaptureModel, hasOpenCodeGoSignIn, isDirectory, loadKeptConversations, museAddonDir, waitingDir } from "../bd-capture-shared.mjs";

// A run that has not ended within this limit is stopped and counts as failed.
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

// After the limit, pi is sent SIGTERM first so it cleans up the commands it
// started (its bash tool's processes are detached and only its signal handler
// stops them); a run still going after this grace is sent SIGKILL.
const TERM_GRACE_MS = 1000;

// After pi exits, its output pipes can still be held open by a command it
// left behind, and `close` waits for every holder. Settle this long after
// the exit if the pipes have not closed by then, giving output pi already
// wrote time to arrive first; a command that never ends must not hold the
// runner past its time limit.
const EXIT_SETTLE_MS = 250;

// Above this many memories a capture run also tidies the list (fac-60v.20.20).
const TIDY_AT = 15;

// Failures in a row that stop this launch until the next one.
const STOP_AFTER_FAILURES = 2;

// A failed run's last printed line is kept to this many characters in the
// record, beside the model's name, so a later warning can say why it failed.
const LAST_LINE_MAX_CHARS = 300;

const promptFor = (file, why) => `You keep the lasting lessons of a pi session in this repo's Beads memory. Part of the session's conversation (${why}) is in ${file}: user and assistant text, and tool errors. Today is ${new Date().toISOString().slice(0, 10)}.

1. Run \`bd memories\` to see what is already saved.
2. Pick out only lessons that will still matter in a future session in this repo: a gotcha, a convention, a decision and its reason, a fact about how the project or its tools behave. Leave out status and progress (the Beads issues hold those), anything already saved, guesses, and anything secret (tokens, keys, passwords).
3. For each lesson: when it updates or contradicts a saved memory, rewrite that memory with \`bd remember --key <its key> "<new text>"\`; otherwise add it with \`bd remember "<text>"\`. Write each as one or two plain sentences a stranger understands, with the date when it records a decision.
4. When nothing is worth keeping, save nothing; that is the usual outcome.
5. When \`bd memories\` lists more than ${TIDY_AT} entries, also tidy the whole list, since every session loads all of it: merge duplicates into one entry (\`bd remember --key\` on the one kept, \`bd forget <key>\` on the rest), rewrite an entry a later one supersedes, and forget an entry that is no longer true. Check a doubtful claim against the repo (git log, rg, \`bd show\`) before forgetting it, and keep anything you cannot disprove.

Change nothing else: no files, no issues. End by listing each memory you added, updated or forgot, one per line with its key and, for an update or a forget, the reason and the old text; or the words "nothing saved".`;

const flagValue = (args, flag) => {
	const index = args.indexOf(flag);

	return index >= 0 ? args[index + 1] : undefined;
};

const isString = (value) => typeof value === "string";

const parseModels = (raw) => {
	if (raw === undefined) {return [];}

	try {
		const value = JSON.parse(raw);

		if (!Array.isArray(value) || !value.every(isString)) {return [];}

		return value;
	} catch {
		return [];
	}
};

const timeoutFromEnv = () => {
	const parsed = Number(process.env.BD_CAPTURE_TIMEOUT_MS);

	return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
};

const appendToLog = (logPath, text) => {
	try {
		appendFileSync(logPath, text);
	} catch {
		// The log itself cannot be written (a full disk, say): drop the line
		// silently rather than draw over anything on a screen.
	}
};

const logLine = (logPath, line) => {
	appendToLog(logPath, `\n== ${new Date().toISOString()} ${line}\n`);
};

const removeFolder = (folder) => {
	try {
		rmSync(folder, { force: true, recursive: true });
	} catch {
		// Removing a kept conversation is best effort: a later launch retries it.
	}
};

const lockPathFor = (agentDir) => join(agentDir, "bd-capture-runner.lock");

const readLockPid = (lockPath) => {
	try {
		const parsed = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);

		return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
	} catch {
		return null;
	}
};

const pidAlive = (pid) => {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		if (!(error instanceof Error) || !("code" in error)) {return false;}

		return error.code !== "ESRCH";
	}
};

// This program's own file name, as it appears in a runner's command line.
const RUNNER_NAME = basename(import.meta.filename);

// Whether the lock's pid still names a runner. Its command line, read from
// /proc on Linux and from `ps -ww -o command=` where there is no /proc
// (macOS), proves it one of two ways: a node process whose script argument
// is this runner program, or a command line where this runner's file name
// is immediately followed by --agent-dir (the way the extension launches
// it, which also reads right when a path contains spaces and ps joins the
// arguments). Merely mentioning the runner's file name -- an editor with it
// open, say -- is neither. The agent folder's own spelling is never
// compared: the same folder spelled with a trailing slash, through a
// symlink, or where ps escapes a non-ASCII letter in a non-UTF-8 locale
// must still read as the working runner it is, never as a stranger whose
// lock a second launch may take. True or false when a command line could
// be read (an empty one is no runner), and null when none could: the caller
// then treats the lock as held, so a holder that cannot be read never lets
// two runners run at once, while a pid the system has since given to
// another program (a sleep, say) is stale and is taken over. A runner for
// another agent folder also answers to the proof and holds this folder's
// lock only until it ends, never forever.
const holderIsRunner = (pid) => {
	let command = null;
	let tokens = null;

	try {
		const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");

		tokens = raw.split("\0");
		command = tokens.join(" ");
	} catch {
		// -ww keeps ps from cutting a long command line short before the
		// runner's file name, however narrow a terminal it inherits.
		const ps = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000 });

		if (ps.status === 0 && typeof ps.stdout === "string") {
			command = ps.stdout.trim();
			tokens = command.split(/\s+/).filter((token) => token !== "");
		}
	}

	if (command === null || tokens === null) {return pidAlive(pid) ? null : false;}

	const first = tokens[0] ?? "";
	const scriptParts = [];

	for (const token of tokens.slice(1)) {
		if (token.startsWith("-")) {break;}

		scriptParts.push(token);
	}

	const firstName = basename(first);
	const isNode = firstName === "node" || firstName === "nodejs";
	const runsThisRunner = isNode && basename(scriptParts.join(" ")) === RUNNER_NAME;
	const launchedWithAgentDir = command.includes(`${RUNNER_NAME} --agent-dir `);

	return runsThisRunner || launchedWithAgentDir;
};

const sleepMs = (ms) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

// Takes the lock for this agent folder, or reports that another runner holds
// it. A lock left by a runner that is gone, or naming a live program that is
// not a runner, is removed and taken over. The
// holder writes its pid to a private temporary file, then links it into
// place: link creates the lock atomically, so the lock file is never seen
// empty or half-written. (A rival still waits briefly for a pid on a lock
// with none readable, which only an older runner can leave behind.)
const acquireLock = async (agentDir) => {
	const lockPath = lockPathFor(agentDir);
	const temporary = `${lockPath}.tmp-${process.pid}`;

	const removeTemporary = () => {
		try {
			rmSync(temporary, { force: true });
		} catch {
			// Removing the temporary pid file is best effort.
		}
	};

	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			writeFileSync(temporary, `${process.pid}\n`, { mode: 0o600 });
			linkSync(temporary, lockPath);
			removeTemporary();

			return true;
		} catch {
			// The lock is taken, or cannot be written: the pid check decides.
			removeTemporary();
		}

		let owner = readLockPid(lockPath);

		for (let grace = 0; owner === null && grace < 40; grace++) {
			await sleepMs(25);
			owner = readLockPid(lockPath);
		}

		// A live pid alone does not hold the lock: after a restart the system
		// may have given a dead runner's pid to another program, however alive
		// that program is. Only a pid that still names a runner, or one whose
		// command line could not be read, keeps a rival out.
		if (owner !== null && owner !== process.pid && pidAlive(owner) && holderIsRunner(owner) !== false) {return false;}

		// Take the stale lock over by renaming it aside, then linking ours into
		// the free slot. Renaming is atomic, so only one taker moves any given
		// lock; the moved file is checked against the owner seen above (and
		// that pid checked again, in case the system gave it to a runner in
		// between), and put back by link when it turns out to be a newer
		// runner's lock.
		const stalePath = `${lockPath}.stale-${process.pid}`;

		try {
			renameSync(lockPath, stalePath);
		} catch {
			continue;
		}

		const movedOwner = readLockPid(stalePath);

		// Our own pid in the moved lock is the stale lock naming this very
		// runner (the system gave a dead runner's number to this launch): it
		// is not a rival holding the lock, however runner-like we look.
		if (movedOwner !== owner || (movedOwner !== null && movedOwner !== process.pid && holderIsRunner(movedOwner) === true)) {
			try {
				linkSync(stalePath, lockPath);
			} catch {
				// The slot is taken again already; that holder decides next.
			}
		}

		try {
			rmSync(stalePath, { force: true });
		} catch {
			// Removing the renamed stale lock is best effort; the next attempt retries.
		}
	}

	return false;
};

const releaseLock = (agentDir) => {
	if (readLockPid(lockPathFor(agentDir)) !== process.pid) {return;}

	try {
		rmSync(lockPathFor(agentDir), { force: true });
	} catch {
		// Releasing the lock is best effort: a stale pid is taken over later.
	}
};

// Never-tried first (oldest captured first), then longest since the last try.
const compareKept = (a, b) => {
	const aNever = a.record.lastTriedAt === null;
	const bNever = b.record.lastTriedAt === null;

	if (aNever !== bNever) {return aNever ? -1 : 1;}

	if (aNever && bNever) {
		if (a.record.capturedAt !== b.record.capturedAt) {return a.record.capturedAt < b.record.capturedAt ? -1 : 1;}
	} else {
		const aTried = a.record.lastTriedAt ?? "";
		const bTried = b.record.lastTriedAt ?? "";

		if (aTried !== bTried) {return aTried < bTried ? -1 : 1;}

		if (a.record.capturedAt !== b.record.capturedAt) {return a.record.capturedAt < b.record.capturedAt ? -1 : 1;}
	}

	return a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0;
};

// Staging folders a crashed store left behind are removed once this old; a
// younger one may still be being written by the extension storing into it.
const STALE_STAGING_MS = 24 * 60 * 60 * 1000;

const cleanupStaleStaging = (agentDir, logPath) => {
	const root = waitingDir(agentDir);
	let names;

	try {
		names = readdirSync(root);
	} catch {
		return;
	}

	const cutoff = Date.now() - STALE_STAGING_MS;

	for (const name of names) {
		if (!name.startsWith(".staging-")) {continue;}

		const folder = join(root, name);

		try {
			const info = statSync(folder);

			if (info.isDirectory() && info.mtimeMs < cutoff) {
				removeFolder(folder);
				logLine(logPath, `removed leftover staging folder ${folder}`);
			}
		} catch {
			// A staging folder that cannot be read is left for the next launch.
		}
	}
};

// The kept conversations in the order this runner works through them: the
// shared reading of the waiting folder, sorted never-tried first, then the
// one tried longest ago. The skipped folders come back beside them for main
// to name in the log, once a launch.
const loadKept = (agentDir) => {
	const loaded = loadKeptConversations(agentDir);

	loaded.kept.sort(compareKept);

	return loaded;
};

// Whether the sign-in or add-on behind one model is present right now. A
// model from neither provider is tried as listed.
const modelAvailable = (model, agentDir) => {
	if (model.startsWith("opencode-go/")) {return hasOpenCodeGoSignIn(agentDir);}

	if (model.startsWith("muse-sdk/")) {return existsSync(museAddonDir(agentDir));}

	return true;
};

const closeLog = (handle) => {
	if (handle === undefined) {return;}

	try {
		closeSync(handle);
	} catch {
		// Closing the log handle is best effort: the run is over either way.
	}
};

// The Beads store a kept conversation was captured from, as its record
// names it. Records stored before captures named the store have no beadsDir
// and no recorded Beads settings: their project's own .beads folder is the
// store when it stands, and otherwise null, leaving the run's folder to be
// discovered as before, with no launcher setting reaching the run either way.
const capturedBeadsDir = (record) => {
	if (typeof record.beadsDir === "string" && record.beadsDir !== "") {return record.beadsDir;}

	if (record.projectFolder !== null && isDirectory(join(record.projectFolder, ".beads"))) {
		return join(record.projectFolder, ".beads");
	}

	return null;
};

// One model run on one conversation, in the session's folder (or the project's
// main folder when that is gone). Exit 0 is saved; anything else is failed.
// The run's output goes to the log as before, and its last non-empty line is
// kept for the failure record. The run's Beads settings are the ones recorded
// with the conversation, never the ones this runner inherited from the
// session that launched it: bd chooses its store from BEADS_DIR, BEADS_DB
// and BD_DB, the BEADS_DOLT_SERVER_* settings and similar variables, so an
// inherited setting would save this project's lessons in another project's
// memories (or lose them where the launcher's store is wrong for the
// folder), and the conversation would still be removed as saved. BEADS_DIR
// itself is the store `bd where` named at capture, set over the recorded
// settings: a session that had BEADS_DB pointing at another store saw that
// store in `bd prime` and `bd where` while `bd remember` alone would have
// written to its own folder's store; with BEADS_DIR set to the named store,
// remember follows where and prime, which is what that session was shown.
const runPiOnce = async (config, model, cwd, record, promptText) => {
	// The backup loads the Muse add-on explicitly, since -ne leaves installed
	// extensions (and so this provider) out, and passes no training setting:
	// the add-on then uses the person's saved Muse choice.
	const prefix = model.startsWith("muse-sdk/") ? ["-e", museAddonDir(config.agentDir)] : [];
	const args = [...prefix, "-ne", "-ns", "-p", "--no-session", "--model", model, "--tools", "bash,read", promptText];

	let log;

	try {
		log = openSync(config.logPath, "a");
	} catch {
		log = undefined;
	}

	return await new Promise((resolve) => {
		let settled = false;
		let timedOut = false;
		let child;

		const timers = [];
		const decoders = { stderr: new StringDecoder("utf8"), stdout: new StringDecoder("utf8") };
		const partials = { stderr: "", stdout: "" };

		let lastLine = null;

		const noteLine = (line) => {
			const trimmed = line.trim();

			if (trimmed) {lastLine = trimmed.slice(0, LAST_LINE_MAX_CHARS);}
		};

		const feed = (stream, chunk) => {
			if (log !== undefined) {
				try {
					writeSync(log, chunk);
				} catch {
					// The log cannot be written: the line is still captured for
					// the record below, and the run goes on.
				}
			}

			const lines = (partials[stream] + decoders[stream].write(chunk)).split("\n");

			partials[stream] = lines.pop() ?? "";

			for (const line of lines) {
				noteLine(line);
			}
		};

		// The last non-empty line printed, counting a final line with no newline
		// at the end of either stream; stderr is read last, so an unterminated
		// error line wins over unterminated progress on stdout.
		const lastPrintedLine = () => {
			noteLine(partials.stdout + decoders.stdout.end());
			noteLine(partials.stderr + decoders.stderr.end());

			return lastLine;
		};

		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			timers.push(
				setTimeout(() => {
					child.kill("SIGKILL");
				}, TERM_GRACE_MS),
			);
		}, config.timeoutMs);

		timers.push(timer);

		const settle = (result) => {
			if (settled) {return;}

			settled = true;

			for (const pending of timers) {
				clearTimeout(pending);
			}

			closeLog(log);
			resolve(result);
		};

		const env = beadsEnvForRun(process.env, record.beadsEnv, capturedBeadsDir(record));

		try {
			child = spawn(config.piNode, [config.piEntry, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			settle({ error: `${model} failed to start: ${error instanceof Error ? error.message : String(error)}`, ok: false });

			return;
		}

		child.stdout?.on("data", (chunk) => {
			feed("stdout", chunk);
		});
		child.stderr?.on("data", (chunk) => {
			feed("stderr", chunk);
		});
		child.on("error", (error) => {
			settle({ error: `${model} failed to start: ${error.message}`, ok: false });
		});

		const settleRun = (code, signal) => {
			const printed = lastPrintedLine();
			const suffix = printed === null ? "" : `: ${printed}`;

			if (code === 0) {
				settle({ ok: true });
			} else if (timedOut) {
				settle({ error: `${model} timed out after ${config.timeoutMs} ms${suffix}`, ok: false });
			} else if (code === null) {
				settle({ error: `${model} stopped by ${signal ?? "a signal"}${suffix}`, ok: false });
			} else {
				settle({ error: `${model} exited ${code}${suffix}`, ok: false });
			}
		};

		child.on("close", (code, signal) => {
			settleRun(code, signal);
		});
		child.on("exit", (code, signal) => {
			timers.push(
				setTimeout(() => {
					child.stdout?.destroy();
					child.stderr?.destroy();
					child.unref();
					settleRun(code, signal);
				}, EXIT_SETTLE_MS),
			);
		});
	});
};

const saveRecord = (folder, record) => {
	const temporary = join(folder, "record.json.tmp");

	try {
		writeFileSync(temporary, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
		renameSync(temporary, join(folder, "record.json"));
	} catch {
		// Recording a failed try is best effort: the conversation stays kept
		// either way, and the next try records its own failure.
	}
};

// Tries one kept conversation on each available model, in order. Saving
// removes it; failing keeps it with the failure recorded.
const attempt = async (config, kept) => {
	const { record } = kept;

	const cwd = isDirectory(record.sessionFolder)
		? record.sessionFolder
		: record.projectFolder !== null && isDirectory(record.projectFolder)
			? record.projectFolder
			: null;

	if (cwd === null) {
		removeFolder(kept.folder);
		logLine(config.logPath, `${record.sessionFolder} (${record.why}) conversation removed: neither the session folder nor the project's main folder exists`);

		return "removed";
	}

	const available = config.models.filter((model) => modelAvailable(model, config.agentDir));

	if (available.length === 0) {return "skipped";}

	const triedAt = new Date().toISOString();
	const promptText = promptFor(join(kept.folder, "conversation.md"), record.why);
	const errors = [];

	for (const model of available) {
		const result = await runPiOnce(config, model, cwd, record, promptText);

		if (result.ok) {
			removeFolder(kept.folder);
			logLine(config.logPath, `${cwd} (${record.why}) capture saved`);

			return "saved";
		}

		errors.push(result.error);
	}

	if (record.firstFailureAt === null) {record.firstFailureAt = triedAt;}

	record.lastError = errors.join("; ");
	record.lastTriedAt = triedAt;
	saveRecord(kept.folder, record);
	logLine(config.logPath, `${cwd} (${record.why}) capture failed: ${record.lastError}`);

	return "failed";
};

const main = async (config) => {
	try {
		mkdirSync(config.agentDir, { mode: 0o700, recursive: true });
	} catch {
		return;
	}

	if (config.models.length === 0 || config.piEntry === "") {
		logLine(config.logPath, "runner not started: no pi command or no model list was passed to it");

		return;
	}

	if (!(await acquireLock(config.agentDir))) {return;}

	try {
		if (!hasAnyCaptureModel(config.agentDir)) {return;}

		cleanupStaleStaging(config.agentDir, config.logPath);

		// Works through what is waiting, loading and sorting again before each
		// conversation and taking the first not yet attempted in this launch:
		// a never-tried conversation stored while this launch was working
		// (whose own launch found the lock held and left) is taken next, ahead
		// of the tried backlog, not after it. A conversation attempted in this
		// launch is never tried twice in it, failed or not.
		const attempted = new Set();
		const skippedLogged = new Set();
		let consecutiveFailures = 0;
		let stopped = false;

		while (!stopped) {
			const loaded = loadKept(config.agentDir);

			for (const skipped of loaded.skipped) {
				if (skippedLogged.has(skipped)) {continue;}

				skippedLogged.add(skipped);
				logLine(config.logPath, `skipped kept conversation at ${skipped}: its record or conversation could not be read`);
			}

			const next = loaded.kept.find((kept) => !attempted.has(kept.folder));

			if (next === undefined) {break;}

			attempted.add(next.folder);

			const outcome = await attempt(config, next);

			if (outcome === "failed") {
				consecutiveFailures++;

				if (consecutiveFailures >= STOP_AFTER_FAILURES) {stopped = true;}
			} else if (outcome === "saved") {
				consecutiveFailures = 0;
			}
		}
	} finally {
		releaseLock(config.agentDir);
	}
};

const cliArgs = process.argv.slice(2);
const agentDir = flagValue(cliArgs, "--agent-dir") ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");

const config = {
	agentDir,
	logPath: join(agentDir, "bd-capture.log"),
	models: parseModels(flagValue(cliArgs, "--models")),
	piEntry: flagValue(cliArgs, "--pi-entry") ?? "",
	piNode: flagValue(cliArgs, "--pi-node") ?? process.execPath,
	timeoutMs: timeoutFromEnv(),
};

try {
	await main(config);
} catch (error) {
	logLine(config.logPath, `runner failed: ${error instanceof Error ? error.message : String(error)}`);
	releaseLock(config.agentDir);
}
