import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type { DbQueryClient } from "@tedix/db/query-client";
import type {
	OrganizationAttemptRuntime,
	OrganizationAttemptSettleInput,
} from "@tedix/db/queries/durable-sqlite/organization-attempt-rpc";
import { attemptCall } from "./interaction-store-attempt-call";
import {
	AttemptLeaseError,
	endLease,
	readLease,
} from "./organization-attempt-lease";
import type { InteractionStorePilotHost } from "./organization-interaction-store";
import { releaseResources } from "./organization-work-state";

/**
 * The stored answer for an exact settlement retry, or null when this
 * Attempt has not settled. If the shared store charged but the receipt
 * write was interrupted, the receipt is rebuilt from the shared store's
 * settled Attempt so the retry neither charges again nor reads as stale.
 */
export async function replaySettlement(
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
