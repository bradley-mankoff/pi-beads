/**
 * The on-disk contract between the two halves of bd-capture: the extension
 * (extensions/bd-capture.ts) stores a conversation to be read later, and the
 * runner (runner/bd-capture-runner.mjs) is the only program that starts model
 * runs on it and removes it once its lessons are saved. Both sides read and
 * write the one JSON record beside each kept conversation, so the record's
 * fields live here in one place.
 *
 * A kept conversation is one folder under bd-capture-waiting/ in pi's agent
 * folder, readable by the person only. It holds conversation.md (the rendered
 * conversation) and record.json (the WaitingRecord below).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const waitingDir = (agentDir) => join(agentDir, "bd-capture-waiting");

export const museAddonDir = (agentDir) => join(agentDir, "npm", "node_modules", "@pipod", "pi-muse-subscription");

// Whether a name is one of bd's environment settings at all: bd lets both the
// BEADS_ and BD_ prefixes choose or affect its store (BEADS_DIR, BEADS_DB and
// BD_DB, the BEADS_DOLT_SERVER_* server settings, and names bd adds over
// time). One definition here serves capturing, clearing and replaying, so a
// new store-choosing name is covered without a list to keep.
const isBeadsEnvName = (name) => name.startsWith("BEADS_") || name.startsWith("BD_");

// A password-shaped name is never written into a kept record, however long
// the conversation waits to be saved: the record is a copy on disk, and a
// password belongs in the environment or credential store it came from, not
// duplicated beside a conversation. A password set by the session that
// launches the runner is passed to that run instead (see beadsEnvForRun);
// a retry launched without one fails its store check and stays kept.
const isSecretBeadsEnvName = (name) => name.includes("PASSWORD") || name.includes("SECRET") || name.includes("TOKEN");

const isRecordableBeadsEnvName = (name) => isBeadsEnvName(name) && !isSecretBeadsEnvName(name);

// The Beads settings a session had when it captured its conversation, as a
// plain object for the record: every BEADS_*/BD_* setting in the given
// environment except password-shaped ones. The extension snapshots its own
// environment at capture; the runner replays the snapshot later.
export const captureBeadsEnv = (env) =>
	Object.fromEntries(Object.entries(env).filter(([name, value]) => isRecordableBeadsEnvName(name) && typeof value === "string"));

// The environment one model run sees: the runner's inherited environment with
// every non-password BEADS_*/BD_* setting cleared, then the settings recorded
// at capture replayed, then BEADS_DIR set to the store `bd where` named at
// capture.
// bd also chooses its store from BEADS_DOLT_SERVER_MODE and its port and
// database names, BEADS_DB and BD_DB, and similar variables even when
// BEADS_DIR is right, so clearing only BEADS_DIR would let the launching
// session's settings point the run at another project's store (or nowhere)
// while the conversation is still removed as saved. No recorded name outside
// the two prefixes, and no password-shaped name, is replayed, whatever a
// record holds. When no store was recorded and none stands in the project,
// BEADS_DIR is cleared too and the run's folder is discovered as before.
//
// Password-shaped settings are the one exception to clearing: one in the
// inherited environment -- set by the session that launched the runner --
// is kept, so a store that needs a password can still be reached. It is
// never recorded (captureBeadsEnv leaves it out) and no recorded value is
// ever replayed over it, so it reaches only the launch that inherited it.
export const beadsEnvForRun = (env, beadsEnv, beadsDir) => {
	const runEnv = { ...env };

	for (const name of Object.keys(runEnv)) {
		if (isBeadsEnvName(name) && !isSecretBeadsEnvName(name)) {delete runEnv[name];}
	}

	if (beadsEnv !== null && typeof beadsEnv === "object" && !Array.isArray(beadsEnv)) {
		for (const [name, value] of Object.entries(beadsEnv)) {
			if (isRecordableBeadsEnvName(name) && typeof value === "string") {runEnv[name] = value;}
		}
	}

	if (typeof beadsDir === "string" && beadsDir !== "") {runEnv.BEADS_DIR = beadsDir;}
	else {delete runEnv.BEADS_DIR;}

	return runEnv;
};

// The values of any password-shaped BEADS_*/BD_* settings in the given
// environment, longest first so a shorter value never replaces part of a
// longer one before the longer is redacted whole.
export const beadsSecretValues = (env) =>
	Object.entries(env)
		.filter(([name, value]) => isBeadsEnvName(name) && isSecretBeadsEnvName(name) && typeof value === "string" && value !== "")
		.map(([, value]) => value)
		.sort((a, b) => b.length - a.length);

// Text with the values of any password-shaped BEADS_*/BD_* settings in the
// given environment replaced, for text that will be written down (a kept
// conversation's record, or the log): a password the launching session lent
// a run must not be copied into either by way of an error message bd prints
// or output a model quotes from its environment.
export const redactBeadsSecrets = (text, env) => {
	let redacted = text;

	for (const value of beadsSecretValues(env)) {
		redacted = redacted.replaceAll(value, "[redacted]");
	}

	return redacted;
};

// Narrows a parsed JSON value to a stored credential object.
const isCredentialObject = (value) => {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {return false;}

	return true;
};

// Narrows a parsed auth.json to an object whose OpenCode Go entry, when it
// has one, is a stored credential object.
const isAuthFile = (value) => {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {return false;}

	if (!("opencode-go" in value)) {return true;}

	return isCredentialObject(value["opencode-go"]);
};

// An OpenCode Go sign-in is a stored credential for that provider in the
// agent folder's auth.json, as pi itself reads it, or the API key in the
// environment pi falls back to. Nothing is read beyond whether one exists.
export const hasOpenCodeGoSignIn = (agentDir) => {
	if (process.env.OPENCODE_API_KEY?.trim()) {return true;}

	try {
		const value = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"));

		if (!isAuthFile(value)) {return false;}

		return value["opencode-go"] !== undefined;
	} catch {
		return false;
	}
};

// Whether any model bd-capture uses can be reached at all: an OpenCode Go
// sign-in for the first model, or the installed Muse add-on for the backup.
// With neither, a conversation is never stored and no run ever starts, so
// conversations cannot pile up that nothing can read.
export const hasAnyCaptureModel = (agentDir) => hasOpenCodeGoSignIn(agentDir) || existsSync(museAddonDir(agentDir));

// Narrows a parsed record.json to a WaitingRecord, checking every field the
// runner relies on. Anything else is not a record the runner will touch.
export const isWaitingRecord = (value) => {
	if (value === null || typeof value !== "object") {return false;}

	if (!("capturedAt" in value) || !("firstFailureAt" in value) || !("lastError" in value) || !("lastTriedAt" in value)) {return false;}

	if (!("projectFolder" in value) || !("sessionFolder" in value) || !("why" in value)) {return false;}

	// beadsDir is absent on records stored before captures began naming the
	// Beads store `bd where` reported; the runner falls back to the
	// project's own .beads folder for those. beadsEnv is likewise absent on
	// those records; when present it must be a plain object of strings (the
	// runner filters its names again before replaying any of them).
	if ("beadsDir" in value && value.beadsDir !== null && typeof value.beadsDir !== "string") {return false;}

	if (
		"beadsEnv" in value &&
		value.beadsEnv !== null &&
		(typeof value.beadsEnv !== "object" || Array.isArray(value.beadsEnv) || Object.values(value.beadsEnv).some((entry) => typeof entry !== "string"))
	) {
		return false;
	}

	return (
		typeof value.capturedAt === "string" &&
		(value.firstFailureAt === null || typeof value.firstFailureAt === "string") &&
		(value.lastError === null || typeof value.lastError === "string") &&
		(value.lastTriedAt === null || typeof value.lastTriedAt === "string") &&
		(value.projectFolder === null || typeof value.projectFolder === "string") &&
		typeof value.sessionFolder === "string" &&
		typeof value.why === "string"
	);
};

// Whether a path is a folder, false when it cannot be read as one.
export const isDirectory = (path) => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

// Every kept conversation in the waiting folder whose record can be read, and
// the folders that could not be read listed apart in skipped, in the order
// the waiting folder lists them. A kept conversation is a folder holding its
// conversation and a record isWaitingRecord accepts; dot-prefixed staging
// folders are not kept conversations, and a plain file among them is neither
// kept nor skipped. Callers decide their own order and what to do with the
// skipped folders: the runner sorts and names them in the log, and the
// extension's warning only counts the kept ones old enough.
export const loadKeptConversations = (agentDir) => {
	const root = waitingDir(agentDir);
	let names;

	try {
		names = readdirSync(root);
	} catch {
		return { kept: [], skipped: [] };
	}

	const kept = [];
	const skipped = [];

	for (const name of names) {
		if (name.startsWith(".")) {continue;}

		const folder = join(root, name);

		if (!isDirectory(folder)) {continue;}

		if (!existsSync(join(folder, "conversation.md"))) {
			skipped.push(folder);

			continue;
		}

		try {
			const value = JSON.parse(readFileSync(join(folder, "record.json"), "utf8"));

			if (isWaitingRecord(value)) {kept.push({ folder, record: value });}
			else {skipped.push(folder);}
		} catch {
			// A conversation whose record cannot be read is left in place for
			// its owner: nobody guesses at a folder they cannot read whole.
			skipped.push(folder);
		}
	}

	return { kept, skipped };
};
