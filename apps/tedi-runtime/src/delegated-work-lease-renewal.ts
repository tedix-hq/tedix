import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { RpcCallError } from "@tedix/api-client/internal";
import {
	authorityLostReason,
	boundTerminalState,
	isStaleBoundHeartbeat,
	isTransientHeartbeatFailure,
	type LeaseClient,
	readBoundAttempt,
	SELF_SETTLED_ATTEMPT_STATES,
} from "./delegated-work-lease-attempt";
import {
	delegatedWorkLeaseRenewalKey,
	delegatedWorkLeaseTerminalKey,
} from "./delegated-work-lease-keys";

export interface DelegatedWorkLeaseRenewal {
	runId: string;
	workflowInstanceId?: string;
	/** Conversation the turn settles into; how the alarm reads "already settled". */
	sessionKey: string;
	workItemId: string;
	attemptId: string;
	/**
	 * When renewal was FIRST owed for this run. Preserved across re-drives, so
	 * the deadline below measures the run, not the current invocation.
	 */
	armedAt: number;
	/** Consecutive stale-Attempt refusals retried by the renewal tick. */
	staleRetries?: number;
}

/**
 * Renewal cadence, against the Work Attempt's five-minute lease: four
 * consecutive missed alarms before authority lapses.
 */
export const DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS = 60;

/**
 * A racing newer heartbeat can refuse us once. A refusal that persists across
 * ticks means the Attempt is no longer ours, so the tick stops rather than
 * repeating the same CONFLICT every interval.
 */
const DELEGATED_WORK_LEASE_STALE_RETRY_LIMIT = 2;

/** Native intervals recur after callback completion; identical one-shots do not. */
export async function scheduleDelegatedWorkLeaseRenewal(
	runId: string,
	scheduleEvery: (
		seconds: number,
		callback: "onDelegatedWorkLeaseRenewal",
		payload: { runId: string },
		options: { idempotent: true; retry: { maxAttempts: number } },
	) => Promise<unknown>,
): Promise<void> {
	await scheduleEvery(
		DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS,
		"onDelegatedWorkLeaseRenewal",
		{ runId },
		{ idempotent: true, retry: { maxAttempts: 3 } },
	);
}

/**
 * How long a run may hold its Work Attempt on renewal alone.
 *
 * Every ordinary ending — settlement, terminal failure (which also writes an
 * assistant row), cancellation, self-settlement — stops renewal on its own.
 * This is the backstop for the one case none of them cover: a run whose
 * dispatch context disappeared entirely. Six hours matches the exec tool's
 * maximum `timeoutMs`, which is the longest a turn can legitimately be quiet
 * (`COMPUTER_EXECUTION_WAKE_DEADLINE_MS`). Past it the Attempt expires on its
 * own lease, exactly as it does today.
 */
export const DELEGATED_WORK_LEASE_RENEWAL_DEADLINE_MS = 21_600_000;

function workflowIdentityLostReason(
	record: DelegatedWorkLeaseRenewal,
	runId: string,
) {
	return `delegated_workflow_identity_changed: run=${runId} workflow=${record.workflowInstanceId ?? "unknown"} attempt=${record.attemptId} work=${record.workItemId}`;
}

export interface DelegatedWorkLeaseRenewalDeps {
	storage: Pick<DurableObjectStorage, "get" | "put" | "delete">;
	getClient: () => Promise<LeaseClient | null>;
	isSettled: (record: DelegatedWorkLeaseRenewal) => boolean | Promise<boolean>;
	validateWorkflow?: (record: DelegatedWorkLeaseRenewal) => Promise<unknown>;
	observeWorkflow?: (record: DelegatedWorkLeaseRenewal) => Promise<boolean>;
	assertActive: (runId: string) => Promise<void>;
	cancel: (runId: string, reason?: string) => Promise<void>;
	rearm: (delaySeconds: number) => Promise<void>;
	now?: () => number;
}

export class DelegatedWorkflowIdentityError extends Error {}

/** A missing legacy mapping is unknown; a foreign retained mapping is invalid authority. */
export async function validateDelegatedWorkLeaseWorkflow(
	record: DelegatedWorkLeaseRenewal,
	deps: {
		storage: Pick<DurableObjectStorage, "get">;
	},
): Promise<boolean> {
	if (!record.workflowInstanceId) return false;
	const context = await deps.storage.get<{
		runId: string;
		workItemId?: string;
		sessionKey: string;
	}>(`wfctx:${record.workflowInstanceId}`);
	if (!context) return false;
	if (
		context.runId !== record.runId ||
		context.workItemId !== record.workItemId ||
		context.sessionKey !== record.sessionKey
	)
		throw new DelegatedWorkflowIdentityError(
			"Delegated workflow mapping does not own this renewal",
		);
	return true;
}

export async function observeDelegatedWorkLeaseWorkflow(
	record: DelegatedWorkLeaseRenewal,
	deps: {
		storage: Pick<DurableObjectStorage, "get">;
		reconcile: (workflowInstanceId: string) => Promise<boolean>;
	},
): Promise<boolean> {
	if (!(await validateDelegatedWorkLeaseWorkflow(record, deps))) return false;
	return deps.reconcile(record.workflowInstanceId!);
}

/**
 * One durable renewal tick for a delegated run's Work Attempt.
 *
 * Why this is not a timer: renewal used to be a `setTimeout` inside the Durable
 * Object, which made a run's Work authority depend on the isolate that happened
 * to be executing it. A turn that went quiet across an eviction — waiting on a
 * long command, between two workflow re-drives — simply stopped heartbeating,
 * and five minutes later the Attempt expired. The damage was PERMANENT: the
 * retained `worklease:<runId>` binding is deliberately never rebound, so every
 * later re-drive heartbeats the dead Attempt, reads 409, and fences the run,
 * losing even a completed result.
 *
 * So the ticker is the same durable schedule that already watches Workflow
 * terminality and detached commands: an alarm, a storage read, and either a
 * heartbeat plus a re-arm or a clean stop. It survives eviction, redeploy and
 * the gap between two workflow attempts, because none of those are its isolate.
 *
 * Returns whether renewal is still owed. The schedule callback cancels its
 * native interval on false; the missing record also makes stray ticks inert.
 */
export async function renewDelegatedWorkLease(
	runId: string,
	deps: DelegatedWorkLeaseRenewalDeps,
): Promise<boolean> {
	const key = delegatedWorkLeaseRenewalKey(runId);
	const record = await deps.storage.get<DelegatedWorkLeaseRenewal>(key);
	// Nothing is owed: the turn released the lease, or a previous tick stopped.
	if (!record) return false;
	if (await deps.storage.get(delegatedWorkLeaseTerminalKey(runId))) {
		await deps.storage.delete(key);
		return false;
	}
	const now = deps.now?.() ?? Date.now();
	if (now - record.armedAt >= DELEGATED_WORK_LEASE_RENEWAL_DEADLINE_MS) {
		await deps.storage.delete(key);
		return false;
	}
	// The turn produced its answer (including the terminal failure notice that
	// `settleWorkflowFailure` always writes). Authority is no longer owed.
	if (await deps.isSettled(record)) {
		await deps.storage.delete(key);
		return false;
	}
	try {
		await deps.assertActive(runId);
	} catch (error) {
		if (isTransientHeartbeatFailure(error)) {
			await deps.rearm(DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS);
			return true;
		}
		// Already fenced — by a kernel cancel or by an earlier tick's own fence.
		// Re-fencing would be a no-op write; stop instead.
		await deps.storage.delete(key);
		return false;
	}
	try {
		await deps.validateWorkflow?.(record);
	} catch (error) {
		if (error instanceof DelegatedWorkflowIdentityError) {
			await deps.cancel(runId, workflowIdentityLostReason(record, runId));
			await deps.storage.delete(key);
			return false;
		}
		// A transient local read failure is not proof the run ended. Retry next tick.
		console.warn("[work-lease] workflow identity read failed", {
			runId,
			exception: exceptionTopology(error),
		});
		await deps.rearm(DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS);
		return true;
	}
	let client: LeaseClient | null;
	try {
		client = await deps.getClient();
	} catch (error) {
		if (!isTransientHeartbeatFailure(error)) throw error;
		client = null;
	}
	// An unavailable client is not evidence about authority. Keep the alarm.
	if (!client) {
		await deps.rearm(DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS);
		return true;
	}
	try {
		await client.heartbeatWorkAttempt({
			workItemId: record.workItemId,
			attemptId: record.attemptId,
		});
	} catch (error) {
		// A platform outage (5xx, timeout, unreachable) says nothing about
		// authority: the Attempt is still ours until its own lease lapses, at
		// which point the next heartbeat is refused definitively. Fencing the
		// run here destroyed live turns during API saturation.
		if (isTransientHeartbeatFailure(error)) {
			console.warn("[work-lease] heartbeat deferred by a transient failure", {
				runId,
				exception: exceptionTopology(error),
			});
			await deps.rearm(DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS);
			return true;
		}
		const attempt = await readBoundAttempt(client, record);
		const state = boundTerminalState(attempt, record, runId, now);
		// A racing heartbeat can lose its compare-and-set. An unreadable row
		// likewise gives no verdict. In either case only a fresh heartbeat can
		// authorize execution or workflow reconciliation.
		if (!state && attempt !== null && isStaleBoundHeartbeat(error, record)) {
			const retries = record.staleRetries ?? 0;
			if (retries < DELEGATED_WORK_LEASE_STALE_RETRY_LIMIT) {
				await deps.storage.put(key, { ...record, staleRetries: retries + 1 });
				await deps.rearm(DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS);
				return true;
			}
			await deps.cancel(
				runId,
				authorityLostReason(record, runId, "stale_heartbeat_retries_exhausted"),
			);
			await deps.storage.delete(key);
			return false;
		}
		if (!state || !SELF_SETTLED_ATTEMPT_STATES.has(state))
			await deps.cancel(
				runId,
				authorityLostReason(
					record,
					runId,
					state ??
						(attempt === null
							? "attempt_missing"
							: error instanceof RpcCallError
								? `heartbeat_${error.status}`
								: "heartbeat_refused"),
				),
			);
		await deps.storage.delete(key);
		return false;
	}
	// The heartbeat RPC may have overlapped final settlement or cancellation.
	if (await deps.storage.get(delegatedWorkLeaseTerminalKey(runId))) {
		await deps.storage.delete(key);
		return false;
	}
	if (record.staleRetries) {
		await deps.storage.put(key, { ...record, staleRetries: 0 });
	}
	try {
		await deps.assertActive(runId);
	} catch (error) {
		if (isTransientHeartbeatFailure(error)) {
			await deps.rearm(DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS);
			return true;
		}
		await deps.storage.delete(key);
		return false;
	}
	if (deps.observeWorkflow) {
		try {
			if (await deps.observeWorkflow(record)) {
				await deps.storage.delete(key);
				return false;
			}
		} catch (error) {
			if (error instanceof DelegatedWorkflowIdentityError) {
				await deps.cancel(runId, workflowIdentityLostReason(record, runId));
				await deps.storage.delete(key);
				return false;
			}
			// A failed status read or projection cannot establish terminality.
			console.warn("[work-lease] workflow observation failed", {
				runId,
				exception: exceptionTopology(error),
			});
		}
		// Final settlement is recorded before fallible assistant/projection writes.
		if (await deps.storage.get(delegatedWorkLeaseTerminalKey(runId))) {
			await deps.storage.delete(key);
			return false;
		}
	}

	await deps.rearm(DELEGATED_WORK_LEASE_RENEWAL_INTERVAL_SECONDS);
	return true;
}
