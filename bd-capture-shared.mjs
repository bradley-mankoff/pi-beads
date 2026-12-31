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
	// project's own .beads folder for those.
	if ("beadsDir" in value && value.beadsDir !== null && typeof value.beadsDir !== "string") {return false;}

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
