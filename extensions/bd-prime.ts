/**
 * bd-prime: on a pi session's first prompt, runs `bd prime` in the session's folder and
 * adds what it prints (how the project uses Beads, and the lessons saved there with
 * `bd remember`) as a hidden message. Outside a Beads repo bd prints nothing, so nothing
 * is added. bd reads the Beads of the repo it runs in, and a Project Manager runs in its
 * project's repo, so it gets that project's lessons only.
 *
 * At session start it runs `bd prime --max-memory-chars 20000`, so a project with many
 * saved lessons pays for at most 20000 memory characters, with bd's elision banner naming
 * the memories left out and how to recall them (`bd memories`). The explicit flag wins
 * over any project's `prime.max-memory-chars` setting, including a 0 for unlimited, so no
 * repository configuration can defeat the cap. When the capped call fails (bd absent, a
 * nonzero exit, or a timeout) it falls back to `bd prime --no-memories`, the workflow text
 * alone; when that call also fails it injects nothing and raises no error, as it did when
 * bd was absent. It never falls back to bare `bd prime`, which would silently restore the
 * unbounded injection wherever the capped call fails. A capped call that succeeds printing
 * nothing (outside a Beads repo) injects nothing and does not fall back.
 *
 * The two injection kinds are told apart by their customType: memory-bearing injections
 * are "bd-prime" (the type sessions already hold) and workflow-only injections are
 * "bd-prime-workflow-only". A memory-bearing injection in context blocks the session-start
 * injection, so a resumed session still holding one gets no second injection. A
 * workflow-only injection in context does not block it, so a resumed session holding only
 * workflow text still receives its one capped injection.
 *
 * After a compaction it runs `bd prime --no-memories` and sends that workflow-only
 * output as a hidden message, never the capped form, so saved memories enter a session
 * once, at its start, and never again in that session, even when compaction summarised
 * the session-start injection away; mid-run it arrives with the next model call. The
 * workflow-only kind joins the memory-bearing one in blocking that post-compaction
 * injection: either kind still in context (not summarised away) blocks a duplicate,
 * and a failing workflow-only call injects nothing and raises no error.
 *
 * It takes the place of Claude Code's SessionStart hook in each repo's
 * .claude/settings.json, deleted with the Claude Code sunset (fac-60v.26). An instruction
 * to run bd prime was the other way; one of six Project Manager sessions skipped it.
 * The Human's own pi sessions load this file from ~/.pi/agent/extensions and Project
 * Managers with -e, so both start with the same context (the Human, 2026-10-22).
 */
import { execFile } from "node:child_process";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

const MEMORY_BEARING = "bd-prime";
const WORKFLOW_ONLY = "bd-prime-workflow-only";

// The customType of a message this hook injects: memory-bearing or workflow-only.
type InjectionKind = typeof MEMORY_BEARING | typeof WORKFLOW_ONLY;

// A failed call (bd absent, nonzero exit, or timeout) resolves null; a call that succeeds
// printing nothing (outside a Beads repo) resolves "".
const prime = (cwd: string, flags: Array<string> = []): Promise<string | null> =>
	new Promise((resolve) => {
		execFile("bd", ["prime", ...flags], { cwd, timeout: 10_000 }, (err, stdout) => resolve(err ? null : stdout.trim()));
	});

const message = (content: string, customType: InjectionKind) => ({ customType, content, display: false });

// The model's context starts at the last compaction's first kept entry.
const inContext = (branch: Array<SessionEntry>, customTypes: ReadonlyArray<InjectionKind>): boolean => {
	let start = 0;
	branch.forEach((e, i) => {
		if (e.type !== "compaction") {return;}

		const kept = branch.findIndex((k) => k.id === e.firstKeptEntryId);
		start = kept >= 0 ? kept : i;
	});

	return branch
		.slice(start)
		.some((e) => e.type === "custom_message" && customTypes.some((customType) => customType === e.customType));
};

// The workflow text alone, as a workflow-only message; a failed or empty call gives undefined.
const primeWorkflowOnly = async (cwd: string) => {
	const workflow = await prime(cwd, ["--no-memories"]);

	return workflow ? message(workflow, WORKFLOW_ONLY) : undefined;
};

// At session start: the capped call, falling back to workflow-only when it fails.
const primeAtSessionStart = async (cwd: string) => {
	const capped = await prime(cwd, ["--max-memory-chars", "20000"]);

	if (capped) {return message(capped, MEMORY_BEARING);}

	if (capped === null) {return primeWorkflowOnly(cwd);}
};

export default function bdPrime(pi: ExtensionAPI): void {
	let done = false;
	pi.on("before_agent_start", async (event, ctx) => {
		if (done || event.messageType !== "user") {return;}

		done = true;

		if (inContext(ctx.sessionManager.getBranch(), [MEMORY_BEARING])) {return;}

		const injection = await primeAtSessionStart(ctx.cwd);

		if (injection) {return { message: injection };}
	});
	pi.on("session_compact", async (_event, ctx) => {
		const branch = ctx.sessionManager.getBranch();

		if (inContext(branch, [MEMORY_BEARING, WORKFLOW_ONLY])) {return;}

		const injection = await primeWorkflowOnly(ctx.cwd);

		if (injection) {pi.sendMessage(injection);}
	});
}
