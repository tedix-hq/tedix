import { sleep as sleepDefault } from "@tedix/worker-kit/sleep";
import { type FlowContext, FLOW_EXIT_FAIL } from "./flow-context";
import { flowCall, pickString, unwrapFlowRow } from "./flow-gateway";
import { DEFAULT_WATCH_SECONDS } from "./flow-options";
import {
	printFlowError,
	printFlowStatus,
	printWatchResult,
	printWatchTimeout,
} from "./flow-output";

/** `--watch` horizon expired while the run was still active — not a failure. */
const FLOW_EXIT_WATCH_TIMEOUT = 3;
const WATCH_POLL_INTERVAL_MS = 5_000;
const TERMINAL_STATUSES = new Set([
	"completed",
	"failed",
	"canceled",
	"cancelled",
	"terminated",
]);

/**
 * Poll the gateway's compact lifecycle projection until terminal or timeout.
 * The step timeline stays behind `flow inspect`.
 */
export async function watchRun(
	ctx: FlowContext,
	runId: string,
	skillId?: string,
): Promise<number> {
	const sleep = ctx.sleep ?? sleepDefault;
	const now = ctx.now ?? Date.now;
	const horizonMs =
		(ctx.flow.watch && ctx.flow.watch > 0
			? ctx.flow.watch
			: DEFAULT_WATCH_SECONDS) * 1_000;
	const deadline = now() + horizonMs;
	let last: Record<string, unknown> = {};
	let status = "";

	while (now() < deadline) {
		const polled = await flowCall(ctx, "flow.status", { runId });
		if (polled.error) {
			printFlowError(ctx, "polling the run failed", polled.error);
			return FLOW_EXIT_FAIL;
		}
		last = unwrapFlowRow(polled.value);
		status = (pickString(last, "status", "state") ?? "").toLowerCase();
		if (TERMINAL_STATUSES.has(status)) break;
		const remainingMs = deadline - now();
		if (remainingMs <= WATCH_POLL_INTERVAL_MS) {
			// Last wait: leave even if the timer fires early, so no poll starts at expiry.
			if (remainingMs > 0) await sleep(remainingMs);
			break;
		}
		await sleep(WATCH_POLL_INTERVAL_MS);
	}

	if (!TERMINAL_STATUSES.has(status)) {
		printWatchTimeout(ctx, runId, status);
		return FLOW_EXIT_WATCH_TIMEOUT;
	}

	printWatchResult(ctx, runId, status, last, skillId);
	return status === "completed" ? 0 : FLOW_EXIT_FAIL;
}

/** `tedix flow status <runId>` — compact poll, optionally watching to terminal. */
export async function statusFlow(
	ctx: FlowContext,
	runId: string,
): Promise<number> {
	if (!runId) throw new Error("Usage: tedix flow status <runId> [--watch]");
	if (ctx.flow.watch) return watchRun(ctx, runId);
	const polled = await flowCall(ctx, "flow.status", { runId });
	if (polled.error) {
		printFlowError(ctx, "reading run status failed", polled.error);
		return FLOW_EXIT_FAIL;
	}
	const row = unwrapFlowRow(polled.value);
	const status = (
		pickString(row, "status", "state") ?? "unknown"
	).toLowerCase();
	printFlowStatus(ctx, runId, status, row);
	return TERMINAL_STATUSES.has(status) && status !== "completed"
		? FLOW_EXIT_FAIL
		: 0;
}
