import type {
	CommandContext,
	CommandHandler,
	CommandSpec,
} from "./command-types";
import { formatSendResult } from "./commands-run-result";
import { dim, green, yellow } from "./format-colors";
import { printUnknownPayload } from "./format-payloads";
import {
	delegatedChildStopFromPayload,
	type HomeRunSummary,
	isSettledHomeStatus,
	summarizeHomePayload,
} from "./home-payload";
import { firstWord } from "./shared";

/**
 * How long an approval waits for the work it just released.
 *
 * A delegated turn typically takes under a minute end to end, so a budget
 * has to clear a minute comfortably without hanging a terminal forever. Past
 * it the run is reported as unsettled with the command to resume — the same
 * contract `ask` uses, never silence.
 */
const APPROVAL_FOLLOW_BUDGET_MS = 180_000;

function approvalHandler(decision: "approve" | "reject"): CommandHandler {
	return async (args, ctx) => {
		const [homeRunId, note] = firstWord(args);
		if (!homeRunId) throw new Error(`${decision} requires a homeRunId`);
		printUnknownPayload(
			await ctx.client.respondHomeApproval({
				decision,
				homeRunId,
				note: note || `${decision} from tedix-cli`,
			}),
			ctx.json,
			ctx.output,
		);
		// Approving DISPATCHES work; the answer lands asynchronously, long after
		// this ack. Ending here is why an operator could approve a delegation,
		// have the tedi run three model rounds and be billed for them, and see
		// nothing: `status` reports the run SET (what is in flight) and the answer
		// lives in the conversation, which nothing read back. `cancel` already
		// follows its delegated child for exactly this reason.
		//
		// Rejecting releases nothing, so there is nothing to wait for.
		if (decision !== "approve" || ctx.poll === false) return 0;
		return followApprovedRun(homeRunId, ctx);
	};
}

/**
 * Wait for an approved run to settle and report it, or say where it went.
 *
 * Polls rather than streams: an approval is a one-shot shell command, and the
 * event stream is the `run --follow` surface. Any read failure ends the wait
 * quietly — the approval itself already succeeded and must not be reported as
 * failed because a follow-up read did not.
 */
async function followApprovedRun(
	homeRunId: string,
	ctx: CommandContext,
): Promise<number> {
	const deadline = Date.now() + APPROVAL_FOLLOW_BUDGET_MS;
	let summary: HomeRunSummary | null = null;
	try {
		while (Date.now() < deadline) {
			summary = summarizeHomePayload(await ctx.client.readHomeRun(homeRunId));
			// A payload this parser cannot summarize will not start summarizing on
			// the next tick either — waiting out the whole budget for it would
			// hang the terminal on a shape change.
			if (!summary) break;
			if (isSettledHomeStatus(summary.status)) break;
			await new Promise((resolve) =>
				setTimeout(resolve, Math.max(500, ctx.pollIntervalMs)),
			);
		}
	} catch {
		return 0;
	}
	if (!summary) return 0;
	const result = formatSendResult(summary, ctx);
	const out = ctx.output ?? console;
	for (const line of result.stdout) out.log(line);
	for (const line of result.stderr) (ctx.output ?? console).error(line);
	return result.exitCode;
}

async function handleRetry(args: string, ctx: CommandContext): Promise<number> {
	const [workItemId] = firstWord(args);
	if (!workItemId) throw new Error("retry requires a workItemId");
	printUnknownPayload(
		await ctx.client.retryDelegation(workItemId),
		ctx.json,
		ctx.output,
	);
	return 0;
}

async function handleCancel(
	args: string,
	ctx: CommandContext,
): Promise<number> {
	const [homeRunId, reason] = firstWord(args);
	if (!homeRunId) throw new Error("cancel requires a homeRunId");
	const canceled = await ctx.client.cancelHomeRun({
		homeRunId,
		reason: reason || "canceled from tedix-cli",
	});
	if (ctx.json) {
		printUnknownPayload(canceled, true, ctx.output);
	} else {
		(ctx.output ?? console).log(`Cancel requested for ${homeRunId}.`);
	}
	// A cancel of a DELEGATED run propagates a stop to the live child, but that
	// `delegatedChildStop` outcome lands in run.metadata ASYNCHRONOUSLY — after the
	// cancel ack — so the ack alone can't tell the operator whether the child was
	// actually stopped. Read the run once; only if it is a delegation do we poll
	// briefly and surface the outcome (closing the loop without a manual `run`
	// poll). Non-delegated cancels and --json skip this entirely (no delay).
	if (!ctx.json) {
		const first = await ctx.client.readHomeRun(homeRunId);
		const summary = summarizeHomePayload(first);
		const isDelegation = Boolean(
			summary?.delegatedTediId || summary?.childRunId,
		);
		if (isDelegation) {
			let stop = delegatedChildStopFromPayload(first);
			for (let attempt = 0; !stop && attempt < 3; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 1200));
				stop = delegatedChildStopFromPayload(
					await ctx.client.readHomeRun(homeRunId),
				);
			}
			if (stop) {
				const paint = stop.outcome === "succeeded" ? green : yellow;
				const child = stop.childRunId
					? ` ${dim(stop.childRunId, ctx.color)}`
					: "";
				(ctx.output ?? console).log(
					`  ${dim("↳ delegated child stop:", ctx.color)} ${paint(stop.outcome, ctx.color)}${child}`,
				);
			}
		}
	}
	return 0;
}

async function handleSteer(args: string, ctx: CommandContext): Promise<number> {
	const [homeRunId, instruction] = firstWord(args);
	if (!homeRunId || !instruction) {
		throw new Error("steer requires a homeRunId and instruction");
	}
	printUnknownPayload(
		await ctx.client.steerHomeRun({ homeRunId, instruction }),
		ctx.json,
		ctx.output,
	);
	return 0;
}

export const RUN_CONTROL_COMMANDS: CommandSpec[] = [
	{
		argHint: "<homeRunId> [note]",
		handler: approvalHandler("approve"),
		name: "approve",
		summary: "Approve a waiting Home run",
	},
	{
		argHint: "<homeRunId> [note]",
		handler: approvalHandler("reject"),
		name: "reject",
		summary: "Reject a waiting Home run",
	},
	{
		argHint: "<homeRunId> [reason]",
		handler: handleCancel,
		name: "cancel",
		summary: "Cancel a Home run",
	},
	{
		argHint: "<workItemId>",
		handler: handleRetry,
		name: "retry",
		summary: "Retry a blocked delegated Work Item",
	},
	{
		argHint: "<homeRunId> <instruction>",
		handler: handleSteer,
		name: "steer",
		summary: "Add operator steering to an active run",
	},
];
