import type { CommandContext } from "./command-types";
import { formatSummary } from "./format-payloads";
import { type HomeRunSummary, isSettledHomeStatus } from "./home-payload";

/**
 * Map a settled run status to a process exit code so automation can detect
 * outcomes: 0 success, 2 partial/failed/canceled, 4 waiting for approval. A run still
 * executing when the poll budget expires exits EXIT_RUN_UNSETTLED (3) instead.
 */
export function exitCodeForStatus(status: string | undefined): number {
	if (status === "failed" || status === "partial") return 2;
	if (status === "canceled") return 2;
	if (status === "requires_approval") return EXIT_RUN_NEEDS_APPROVAL;
	return 0;
}

/**
 * Exit code for a polled turn whose run was still running/queued server-side
 * when the poll budget (`--poll-timeout-ms`) expired. Distinct from 2
 * (partial/failed/canceled) so automation can tell "still working — follow up with
 * `tedix run <id>`" from a terminal result. `--no-poll` dispatches keep 0.
 */
const EXIT_RUN_UNSETTLED = 3;

/** Polling stops because the run needs a human decision before it can proceed. */
const EXIT_RUN_NEEDS_APPROVAL = 4;

/**
 * Format a settled or waiting send result without writing to the terminal.
 * Shell and interactive callers choose where to emit the same output.
 */
export function formatSendResult(
	summary: HomeRunSummary,
	ctx: Pick<CommandContext, "json" | "color" | "poll">,
): { stdout: string[]; stderr: string[]; exitCode: number } {
	const stdout = formatSummary(summary, ctx.json, ctx.color);
	const stderr: string[] = [];
	// A propose_tool_write run can COMPLETE while internally declining the write —
	// the answer text reads like the draft was made, but nothing was. Flag it and
	// exit non-zero so a human isn't misled and automation can detect it.
	if (summary.writeDeclined) {
		if (!ctx.json) {
			const { stage, detail } = summary.writeDeclined;
			stderr.push(
				`⚠ Write not performed — declined at "${stage}"${detail ? ` (${detail})` : ""}. Nothing was created or sent.`,
			);
		}
		return { stdout, stderr, exitCode: 2 };
	}
	if (!isSettledHomeStatus(summary.status)) {
		// The run is still executing server-side (poll budget expired, or an
		// explicit --no-poll dispatch). Say so explicitly — never end as if the
		// last printed text were the final answer.
		const notice = `Run ${summary.homeRunId} is still ${
			summary.status ?? "running"
		} on the server — this is not the final answer. Follow up with: tedix run ${summary.homeRunId}`;
		// Fix #8 pattern: human notices go to stderr in --json mode so they never
		// corrupt the JSON stdout stream.
		if (ctx.json) stderr.push(notice);
		else stdout.push(notice);
		// Exit 3 only when the caller actually waited for settlement; --no-poll is
		// a deliberate fire-and-forget, so a successful dispatch stays 0.
		return {
			stdout,
			stderr,
			exitCode: ctx.poll === false ? 0 : EXIT_RUN_UNSETTLED,
		};
	}
	if (ctx.json && summary.status === "requires_approval") {
		stderr.push(
			`Run ${summary.homeRunId} is waiting for approval. Review with: tedix run ${summary.homeRunId}`,
		);
	}
	return { stdout, stderr, exitCode: exitCodeForStatus(summary.status) };
}

export function reportSendResult(
	summary: HomeRunSummary,
	ctx: Pick<CommandContext, "json" | "color" | "poll" | "output">,
): number {
	const result = formatSendResult(summary, ctx);
	for (const line of result.stdout) (ctx.output ?? console).log(line);
	for (const line of result.stderr) (ctx.output ?? console).error(line);
	return result.exitCode;
}
