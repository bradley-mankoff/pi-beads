/**
 * bd-prime: on a pi session's first prompt, runs `bd prime` in the session's folder and
 * adds what it prints (how the project uses Beads, and the lessons saved there with
 * `bd remember`) as a hidden message. Outside a Beads repo bd prints nothing, so nothing
 * is added. bd reads the Beads of the repo it runs in, and a Project Manager runs in its
 * project's repo, so it gets that project's lessons only.
 *
 * Compaction summarises the message away, so it is added again after each compaction,
 * as Claude Code's hook did; mid-run it arrives with the next model call. A resumed
 * session whose context still holds the message does not get it twice.
 *
 * It takes the place of Claude Code's SessionStart hook in each repo's
 * .claude/settings.json, deleted with the Claude Code sunset (fac-60v.26). An instruction
 * to run bd prime was the other way; one of six Project Manager sessions skipped it.
 * The Human's own pi sessions load this file from ~/.pi/agent/extensions and Project
 * Managers with -e, so both start with the same context (the Human, 2026-10-22).
 */
import { execFile } from "node:child_process";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

const prime = (cwd: string): Promise<string> =>
	new Promise((resolve) => {
		execFile("bd", ["prime"], { cwd, timeout: 10_000 }, (err, stdout) => resolve(err ? "" : stdout.trim()));
	});

const message = (content: string) => ({ customType: "bd-prime", content, display: false });

// The model's context starts at the last compaction's first kept entry.
const inContext = (branch: Array<SessionEntry>): boolean => {
	let start = 0;
	branch.forEach((e, i) => {
		if (e.type !== "compaction") {return;}

		const kept = branch.findIndex((k) => k.id === e.firstKeptEntryId);
		start = kept >= 0 ? kept : i;
	});

	return branch.slice(start).some((e) => e.type === "custom_message" && e.customType === "bd-prime");
};

export default function bdPrime(pi: ExtensionAPI): void {
	let done = false;
	pi.on("before_agent_start", async (event, ctx) => {
		if (done || event.messageType !== "user") {return;}

		done = true;

		if (inContext(ctx.sessionManager.getBranch())) {return;}

		const out = await prime(ctx.cwd);

		if (out) {return { message: message(out) };}
	});
	pi.on("session_compact", async (_event, ctx) => {
		if (inContext(ctx.sessionManager.getBranch())) {return;}

		const out = await prime(ctx.cwd);

		if (out) {pi.sendMessage(message(out));}
	});
}
