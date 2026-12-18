import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type { DbQueryClient } from "@tedix/db/query-client";
import type {
	OrganizationAttemptClaimInput,
	OrganizationAttemptConfirmInput,
	OrganizationAttemptError,
	OrganizationAttemptHeartbeatInput,
	OrganizationAttemptPauseInput,
	OrganizationAttemptReleaseInput,
	OrganizationAttemptResumeInput,
	OrganizationAttemptResult,
	OrganizationAttemptRuntime,
	OrganizationAttemptSettleInput,
} from "@tedix/db/queries/durable-sqlite/organization-attempt-rpc";
import {
	AttemptLeaseError,
	assertCurrentHolder,
	assertLeaseNamesAttempt,
	claimLease,
	confirmLease,
	endLease,
	extendLease,
	readLease,
	releaseLease,
	leaseHoldsSlot,
} from "./organization-attempt-lease";
import {
	readSessionState,
	recordSession,
	extendResources,
	releaseResources,
	reserveResources,
	revokeSession,
} from "./organization-work-state";
import type {
	OrganizationAgentSessionIdentity,
	OrganizationResourceReserveInput,
	OrganizationWorkStateRuntime,
} from "@tedix/db/queries/durable-sqlite/organization-work-state-rpc";
import type { InteractionStorePilotHost } from "./organization-interaction-store";

/**
 * Run one lease operation and return a refusal as data, so a stale or
 * lost claim never breaks the object's input gate. Unknown failures throw.
 * A local `precheck` that refuses answers before the shared store is opened.
 */
async function attemptCall<T>(
	host: InteractionStorePilotHost,
	orgId: string,
	operation: (sql: SqlStorage, db: DbQueryClient) => Promise<T>,
	precheck?: (sql: SqlStorage) => void,
): Promise<OrganizationAttemptResult<T>> {
	host.requirePilot(orgId);
	const sql = host.store(orgId);
	const refusal = (error: unknown) => {
		const detail = attemptErrorDetail(error);
		if (!detail) throw error;
		return { error: detail };
	};
	return host.serialized(async () => {
		try {
			precheck?.(sql);
		} catch (error) {
			return refusal(error);
		}
		return host.withShared(async (db) => {
			try {
				return { ok: await operation(sql, db) };
			} catch (error) {
				return refusal(error);
			}
		});
	});
}

/** First claim wins the fence; every other parallel claim is refused. */
export async function pilotAttemptClaim(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptClaimInput,
): ReturnType<OrganizationAttemptRuntime["organizationAttemptClaim"]> {
	return attemptCall(host, input.orgId, async (sql, db) => {
		const held = readLease(sql, input.workItemId);
		let holderEnded = false;
		if (held && held.state === "active" && leaseHoldsSlot(held, input.now)) {
			// Another path may have ended or reaped the Attempt already.
			const { getRecordedWorkItemAttempt } =
				await import("@tedix/db/queries/work-items/attempt-reads");
			const { ACTIVE_ATTEMPT_STATES } =
				await import("@tedix/db/queries/work-items/factory-state");
			const recorded = await getRecordedWorkItemAttempt(db, {
				orgId: input.orgId,
				workItemId: input.workItemId,
				attemptId: held.attempt_id!,
			});
			holderEnded =
				!recorded ||
				!(ACTIVE_ATTEMPT_STATES as readonly string[]).includes(
					recorded.runtimeState,
				);
		}
		return { fence: claimLease(sql, input, holderEnded) };
	});
}

export async function pilotAttemptConfirm(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptConfirmInput,
): ReturnType<OrganizationAttemptRuntime["organizationAttemptConfirm"]> {
	return attemptCall(host, input.orgId, async (sql) => {
		confirmLease(sql, input);
		return { confirmed: true as const };
	});
}

export async function pilotAttemptRelease(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptReleaseInput,
) {
	host.requirePilot(input.orgId);
	const sql = host.store(input.orgId);
	return host.serialized(async () => {
		const released = releaseLease(sql, input);
		if (released) releaseResources(sql, input.workItemId, input.fence);
		return { released };
	});
}

export async function pilotAttemptHeartbeat(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptHeartbeatInput,
): ReturnType<OrganizationAttemptRuntime["organizationAttemptHeartbeat"]> {
	const assertHolder = (sql: SqlStorage) =>
		assertCurrentHolder(sql, {
			executorType: input.executor.type,
			executorId: input.executor.id,
			sessionId: input.sessionId,
			externalSessionKey: input.externalSessionKey,
			workItemId: input.workItemId,
			attemptId: input.attemptId,
		});
	return attemptCall(
		host,
		input.orgId,
		async (sql, db) => {
			const { heartbeatWorkItemAttempt } =
				await import("@tedix/db/queries/work-items/attempt-heartbeat");
			const attempt = await heartbeatWorkItemAttempt(db, input);
			followAttemptLease(sql, input, attempt.expiresAt);
			return attempt;
		},
		assertHolder,
	);
}

/** The lease and its reservations end when the shared Attempt's lease does. */
function followAttemptLease(
	sql: SqlStorage,
	input: { workItemId: string; attemptId: string },
	expiresAt: string | null,
) {
	if (!expiresAt) return;
	const lease = readLease(sql, input.workItemId);
	extendLease(sql, input.workItemId, input.attemptId, expiresAt);
	// Reservations follow the lease: a live or paused holder keeps counting.
	if (lease?.attempt_id === input.attemptId)
		extendResources(sql, input.workItemId, lease.fence, expiresAt);
}

/**
 * Pause the Attempt this lease names. The holder's own agent or a steward
 * may ask, so only the Attempt is fenced here; the shared store checks who.
 * The lease stays active with its fence and holder for the pause hold, so a
 * claim for the same Work is refused until resume or expiry.
 */
export async function pilotAttemptPause(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptPauseInput,
): ReturnType<OrganizationAttemptRuntime["organizationAttemptPause"]> {
	return attemptCall(
		host,
		input.orgId,
		async (sql, db) => {
			const { pauseWorkItemAttempt } =
				await import("@tedix/db/queries/work-items/attempt-pause");
			const paused = await pauseWorkItemAttempt(db, input);
			followAttemptLease(sql, input, paused.attempt.expiresAt);
			return paused;
		},
		(sql) => assertLeaseNamesAttempt(sql, input.workItemId, input.attemptId),
	);
}

/** Resume under the lease's exact holder, executor session and fence. */
export async function pilotAttemptResume(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptResumeInput,
): ReturnType<OrganizationAttemptRuntime["organizationAttemptResume"]> {
	return attemptCall(
		host,
		input.orgId,
		async (sql, db) => {
			const { resumeWorkItemAttempt } =
				await import("@tedix/db/queries/work-items/attempt-pause");
			const resumed = await resumeWorkItemAttempt(db, input);
			followAttemptLease(sql, input, resumed.attempt.expiresAt);
			return resumed;
		},
		(sql) =>
			assertCurrentHolder(sql, {
				executorType: input.executor.type,
				executorId: input.executor.id,
				sessionId: input.sessionId,
				externalSessionKey: input.externalSessionKey,
				workItemId: input.workItemId,
				attemptId: input.attemptId,
			}),
	);
}

/**
 * The stored answer for an exact settlement retry, or null when this
 * Attempt has not settled. If the shared store charged but the receipt
 * write was interrupted, the receipt is rebuilt from the shared store's
 * settled Attempt so the retry neither charges again nor reads as stale.
 */
async function replaySettlement(
	host: InteractionStorePilotHost,
	sql: SqlStorage,
	db: DbQueryClient,
	input: OrganizationAttemptSettleInput,
) {
	type Receipt = Awaited<
		ReturnType<
			typeof import("@tedix/db/queries/work-items/attempt-settlement").settleWorkItemAttempt
		>
	>;
	const identity = stableStringify({
		executorType: input.executor.type,
		executorId: input.executor.id,
		sessionId: input.sessionId ?? null,
		externalSessionKey: input.externalSessionKey ?? null,
	});
	const stale = (why: string) =>
		new AttemptLeaseError({
			name: "WorkFactoryError",
			code: "STALE_ATTEMPT",
			message: `STALE_ATTEMPT: Attempt ${input.attemptId} ${why}`,
		});
	const prior = sql
		.exec<{
			work_item_id: string;
			identity: string;
			outcome: string;
			receipt: string;
		}>("SELECT * FROM attempt_receipts WHERE attempt_id = ?", input.attemptId)
		.toArray()[0];
	if (prior) {
		if (
			prior.work_item_id !== input.workItemId ||
			prior.identity !== identity ||
			prior.outcome !== input.outcome
		)
			throw stale("already settled with another result");
		return { ...(JSON.parse(prior.receipt) as Receipt), replayed: true };
	}
	const lease = readLease(sql, input.workItemId);
	if (!lease || lease.attempt_id !== input.attemptId) return null;
	const { getRecordedWorkItemAttempt } =
		await import("@tedix/db/queries/work-items/attempt-reads");
	const recorded = await getRecordedWorkItemAttempt(db, {
		orgId: input.orgId,
		workItemId: input.workItemId,
		attemptId: input.attemptId,
	});
	if (!recorded || recorded.outcome === null || recorded.finishedAt === null)
		return null;
	// The shared store settled it. Only the same caller with the same
	// result may recover the receipt.
	if (
		recorded.outcome !== input.outcome ||
		stableStringify({
			executorType: recorded.executorType,
			executorId: recorded.executorId,
			sessionId: recorded.executorSessionId ?? null,
			externalSessionKey: recorded.externalSessionKey ?? null,
		}) !== identity
	)
		throw stale("already settled with another result");
	const { getScopedWorkItem } =
		await import("@tedix/db/queries/work-items/factory-state");
	const receipt: Receipt = {
		workItem: await getScopedWorkItem(db, input.orgId, input.workItemId),
		attempt: recorded,
	};
	host.transactionSync(() => {
		sql.exec(
			"INSERT INTO attempt_receipts VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
			input.attemptId,
			input.workItemId,
			identity,
			input.outcome,
			JSON.stringify(receipt),
		);
		endLease(sql, input.workItemId, input.attemptId);
		releaseResources(sql, input.workItemId);
	});
	return { ...receipt, replayed: true };
}

/** Answer an exact settlement retry before the caller's other checks run. */
export async function pilotAttemptReplay(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptSettleInput,
): ReturnType<OrganizationAttemptRuntime["organizationAttemptReplay"]> {
	return attemptCall(host, input.orgId, async (sql, db) => ({
		receipt: await replaySettlement(host, sql, db, input),
	}));
}

/**
 * Settle once. The receipt stored here is the authoritative answer for the
 * Attempt: an exact retry returns it without touching the shared store, so
 * the charge the first settlement made is never made again.
 */
export async function pilotAttemptSettle(
	host: InteractionStorePilotHost,
	input: OrganizationAttemptSettleInput,
): ReturnType<OrganizationAttemptRuntime["organizationAttemptSettle"]> {
	return attemptCall(host, input.orgId, async (sql, db) => {
		const replay = await replaySettlement(host, sql, db, input);
		if (replay) return replay;
		const identity = stableStringify({
			executorType: input.executor.type,
			executorId: input.executor.id,
			sessionId: input.sessionId ?? null,
			externalSessionKey: input.externalSessionKey ?? null,
		});
		assertCurrentHolder(sql, {
			executorType: input.executor.type,
			executorId: input.executor.id,
			sessionId: input.sessionId,
			externalSessionKey: input.externalSessionKey,
			workItemId: input.workItemId,
			attemptId: input.attemptId,
		});
		const { settleWorkItemAttempt } =
			await import("@tedix/db/queries/work-items/attempt-settlement");
		const settled = await settleWorkItemAttempt(db, input);
		// The shared store has charged once; record the receipt and end the
		// lease together. A crash before this write is recovered by the shared
		// store refusing a second settlement as stale.
		host.transactionSync(() => {
			sql.exec(
				"INSERT INTO attempt_receipts VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
				input.attemptId,
				input.workItemId,
				identity,
				input.outcome,
				JSON.stringify(settled),
			);
			endLease(sql, input.workItemId, input.attemptId);
			releaseResources(sql, input.workItemId);
		});
		return { ...settled, replayed: false };
	});
}

export async function pilotResourceReserve(
	host: InteractionStorePilotHost,
	input: OrganizationResourceReserveInput,
): ReturnType<OrganizationWorkStateRuntime["organizationResourceReserve"]> {
	return attemptCall(host, input.orgId, async (sql) => ({
		reserved: host.transactionSync(() => reserveResources(sql, input)),
	}));
}

export async function pilotAgentSessionRecord(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationWorkStateRuntime["organizationAgentSessionRecord"]
	>[0],
): ReturnType<OrganizationWorkStateRuntime["organizationAgentSessionRecord"]> {
	return attemptCall(host, input.orgId, async (sql) => ({
		state: recordSession(sql, input),
	}));
}

export async function pilotAgentSessionRevoke(
	host: InteractionStorePilotHost,
	input: OrganizationAgentSessionIdentity & { now: string },
) {
	host.requirePilot(input.orgId);
	const sql = host.store(input.orgId);
	return host.serialized(async () => {
		revokeSession(sql, input);
		return { state: "revoked" as const };
	});
}

export async function pilotAgentSessionEntry(
	host: InteractionStorePilotHost,
	input: OrganizationAgentSessionIdentity,
) {
	host.requirePilot(input.orgId);
	const sql = host.store(input.orgId);
	return host.serialized(async () => {
		const state = readSessionState(sql, input);
		return { allowed: state === null || state === "active", state };
	});
}

const ATTEMPT_ERROR_NAMES = new Set([
	"WorkFactoryError",
	"WorkControlError",
	"WorkAdmissionError",
	"WorkAdmissionSpecificationError",
]);

function attemptErrorDetail(error: unknown): OrganizationAttemptError | null {
	if (error instanceof AttemptLeaseError) return error.detail;
	if (!(error instanceof Error) || !ATTEMPT_ERROR_NAMES.has(error.name))
		return null;
	const fields = error as Error & {
		code?: string;
		rejectionCode?: string;
		missingResourceKeys?: string[];
	};
	return {
		name: error.name,
		code: String(fields.code),
		message: error.message,
		rejectionCode: fields.rejectionCode,
		missingResourceKeys: fields.missingResourceKeys,
	};
}
