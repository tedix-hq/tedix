import { RpcCallError } from "@tedix/api-client/internal";
import type { PlatformClient } from "./brain/platform-client";
import { isDurableObjectTurnResetError } from "./durable-object-recovery";

export type Binding = { workItemId: string; attemptId: string };
export type LeaseClient = Pick<
	PlatformClient,
	"listWorkAttempts" | "heartbeatWorkAttempt"
>;

/**
 * Terminal `work_attempts.runtime_state` values that mean THIS run's Work
 * authority ended on purpose — the Attempt was settled mid-turn and is now
 * `finished` or `failed` with a `finished_at`.
 *
 * `expired` and `cancelled` are deliberately NOT here: they are authority taken
 * away (lease lapsed / operator cancel), which must still fence the run.
 */
export const SELF_SETTLED_ATTEMPT_STATES: ReadonlySet<string> = new Set([
	"finished",
	"failed",
]);

type WorkAttempt = Awaited<
	ReturnType<LeaseClient["listWorkAttempts"]>
>["data"][number];

export async function readBoundAttempt(
	client: LeaseClient,
	bound: Binding,
): Promise<WorkAttempt | null | undefined> {
	try {
		let cursor: { at: string; id: string } | undefined;
		do {
			const page = await client.listWorkAttempts({
				workItemId: bound.workItemId,
				cursor,
			});
			const attempt = page.data.find((row) => row.id === bound.attemptId);
			if (attempt) return attempt;
			cursor = page.nextCursor ?? undefined;
		} while (cursor);
		return null;
	} catch {
		return undefined;
	}
}

export function boundTerminalState(
	attempt: WorkAttempt | null | undefined,
	bound: Binding,
	runId: string,
	now: number,
) {
	if (
		attempt?.workItemId !== bound.workItemId ||
		attempt.runId !== runId ||
		attempt.executorType !== "tedi"
	)
		return null;
	if (
		attempt.finishedAt &&
		["finished", "failed", "expired", "cancelled"].includes(
			attempt.runtimeState,
		)
	)
		return attempt.runtimeState;
	if (attempt.expiresAt && Date.parse(attempt.expiresAt) <= now)
		return "expired";
	return null;
}

export function authorityLostReason(
	bound: Binding,
	runId: string,
	state: string,
) {
	return `delegated_work_authority_lost: run=${runId} attempt=${bound.attemptId} work=${bound.workItemId} state=${state}`;
}

/**
 * A heartbeat that never reached a verdict: the platform answered with a
 * server or throttling status, or the call timed out or could not connect. A
 * typed stale heartbeat is reconciled separately against the original row.
 */
export function isTransientHeartbeatFailure(error: unknown): boolean {
	if (error instanceof RpcCallError)
		return (
			error.status === 408 ||
			error.status === 425 ||
			error.status === 429 ||
			error.status >= 500
		);
	if (error instanceof TypeError) return true; // fetch could not connect
	return (
		error instanceof Error &&
		(error.name === "AbortError" ||
			/\b(?:timed out|fetch failed)\b/i.test(error.message) ||
			isDurableObjectTurnResetError(error))
	);
}

/** A concurrent newer heartbeat can produce this same error; it is not terminal proof. */
export function isStaleBoundHeartbeat(error: unknown, bound: Binding): boolean {
	if (
		!(error instanceof RpcCallError) ||
		error.path !== "workItems/heartbeatAttempt" ||
		error.status !== 409
	)
		return false;
	try {
		const detail = JSON.parse(error.detail);
		if (detail?.json?.code !== "CONFLICT") return false;
		const { data, message } = detail.json;
		// Older APIs identified the rejected Attempt only in the message.
		return data === undefined
			? message ===
					`STALE_ATTEMPT: Attempt ${bound.attemptId} is no longer authoritative`
			: data?.reason === "STALE_ATTEMPT" && data.attemptId === bound.attemptId;
	} catch {
		return false;
	}
}
