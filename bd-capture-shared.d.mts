/**
 * Types for bd-capture-shared.mjs. The shared module is plain JavaScript so
 * the runner starts under plain node wherever the package is installed
 * (node refuses to strip types from files under node_modules); the extension
 * is TypeScript and takes its types from here.
 */

// What one kept conversation remembers about itself: where its session ran,
// where its project lives, the Beads store `bd where` named at capture
// (absent on records stored before captures began naming it), why it was
// captured and when, and how its model runs have gone so far.
// firstFailureAt stays null until a run has failed.
export type WaitingRecord = {
	beadsDir?: string | null;
	capturedAt: string;
	firstFailureAt: string | null;
	lastError: string | null;
	lastTriedAt: string | null;
	projectFolder: string | null;
	sessionFolder: string;
	why: string;
};

export declare const waitingDir: (agentDir: string) => string;

export declare const museAddonDir: (agentDir: string) => string;

export declare const hasOpenCodeGoSignIn: (agentDir: string) => boolean;

export declare const hasAnyCaptureModel: (agentDir: string) => boolean;

export declare const isWaitingRecord: (value: unknown) => value is WaitingRecord;

// One kept conversation whose record could be read: its folder and its record.
export type KeptConversation = { folder: string; record: WaitingRecord };

export declare const isDirectory: (path: string) => boolean;

export declare const loadKeptConversations: (agentDir: string) => { kept: Array<KeptConversation>; skipped: Array<string> };
