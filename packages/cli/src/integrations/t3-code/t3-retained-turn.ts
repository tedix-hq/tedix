import { createHash } from "node:crypto";
import type { T3RetainedTurnStatus, T3TurnReceipt } from "../../t3";
import { T3Unavailable } from "./t3-connection-types";
import { t3Idle, t3Liveness } from "./t3-quota";
import { t3LaterRun } from "./t3-run-result";
import { interruptT3Turn, showT3Thread } from "./t3-threads";

export const T3_INTERRUPT_STALE_MS = 5 * 60_000;

export async function stopRetainedT3Turn(
	threadId: string,
	turn: T3TurnReceipt,
	{ read = showT3Thread, interrupt = interruptT3Turn, now = Date.now } = {},
): Promise<T3RetainedTurnStatus> {
	try {
		const state = await read(threadId, 12);
		const { thread } = state;
		if (
			t3Idle(thread) &&
			thread.pendingRequestCount === 0 &&
			!thread.pendingBackgroundTasks?.length
		)
			return { status: "stopped" };
		// Never interrupt a later run, or infer the identity of a turn whose
		// delivery was unconfirmed without the original prompt marker.
		const markedRuns = state.messages.filter(
			(row) => row.role === "user" && row.text.endsWith(turn.marker),
		);
		const runId =
			turn.runId ??
			turn.stopCheck?.runId ??
			(markedRuns.length === 1 ? markedRuns[0]?.runId : null);
		// Runs on a thread are sequential, so the recorded turn cannot hold the
		// Attempt any more. The later run still uses the same checkout.
		if (runId && thread.latestRunId && t3LaterRun(thread, runId))
			return { status: "superseded", runId, laterRunId: thread.latestRunId };
		if (!runId || thread.latestRunId !== runId || thread.activeRunId !== runId)
			return { status: "pending" };
		const activity = createHash("sha256")
			.update(
				JSON.stringify([
					thread.pendingRequestCount,
					thread.pendingBackgroundTasks,
					t3Liveness(state, runId).progress,
				]),
			)
			.digest("hex");
		const prior = turn.stopCheck;
		if (prior?.runId !== runId) {
			// A successful dispatch records the request, not that the provider
			// stopped. Start the clock only once T3 has accepted the command.
			await interrupt(threadId, runId);
			return {
				status: "pending",
				check: { runId, activity, unchangedSince: now() },
			};
		}
		if (activity !== prior.activity)
			return {
				status: "pending",
				check: { runId, activity, unchangedSince: now() },
			};
		if (now() - prior.unchangedSince < T3_INTERRUPT_STALE_MS)
			return { status: "pending", check: prior };
		return {
			status: "abandoned",
			runId,
			provider: thread.providerInstanceId,
			model: thread.model,
		};
	} catch (error) {
		// A deleted thread can run nothing; waiting for it would never end.
		if (
			error instanceof Error &&
			!(error instanceof T3Unavailable) &&
			error.message.startsWith(`Thread ${threadId} is no longer available`)
		)
			return { status: "stopped" };
		// An unavailable host or rejected command is not evidence of inactivity.
		return { status: "pending" };
	}
}
