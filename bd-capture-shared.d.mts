/**
 * Types for bd-capture-shared.mjs. The shared module is plain JavaScript so
 * the runner starts under plain node wherever the package is installed
 * (node refuses to strip types from files under node_modules); the extension
 * is TypeScript and takes its types from here.
 */

// What one kept conversation remembers about itself: where its session ran,
// where its project lives, the Beads store `bd where` named at capture and
// the BEADS_*/BD_* settings that session had (both absent on records stored
// before captures began naming them; a password is never among the settings),
// why it was captured and when, and how its model runs have gone so far.
// firstFailureAt stays null until a run has failed.
export type WaitingRecord = {
	beadsDir?: string | null;
	beadsEnv?: Record<string, string> | null;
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

// The Beads settings in an environment worth recording with a conversation:
// every BEADS_*/BD_* setting except password-shaped ones.
export declare const captureBeadsEnv: (env: Record<string, string | undefined>) => Record<string, string>;

// The environment one model run sees: the inherited environment with every
// non-password BEADS_*/BD_* setting cleared, the recorded settings replayed,
// BEADS_DIR set to the store named at capture (cleared when there is none),
// and any password-shaped setting the inherited environment had kept (it is
// never recorded, and no recorded one is replayed).
export declare const beadsEnvForRun: (
	env: Record<string, string | undefined>,
	beadsEnv: Record<string, string> | null | undefined,
	beadsDir: string | null,
) => Record<string, string | undefined>;

// The values of any password-shaped BEADS_*/BD_* settings in the given
// environment, longest first.
export declare const beadsSecretValues: (env: Record<string, string | undefined>) => Array<string>;

// Text with the values of any password-shaped BEADS_*/BD_* settings in the
// given environment replaced, for text that will be written down.
export declare const redactBeadsSecrets: (text: string, env: Record<string, string | undefined>) => string;

export declare const hasOpenCodeGoSignIn: (agentDir: string) => boolean;

export declare const hasAnyCaptureModel: (agentDir: string) => boolean;

export declare const isWaitingRecord: (value: unknown) => value is WaitingRecord;

// One kept conversation whose record could be read: its folder and its record.
export type KeptConversation = { folder: string; record: WaitingRecord };

export declare const isDirectory: (path: string) => boolean;

export declare const loadKeptConversations: (agentDir: string) => { kept: Array<KeptConversation>; skipped: Array<string> };
