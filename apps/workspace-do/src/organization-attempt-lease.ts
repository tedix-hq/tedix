import type {
	OrganizationAttemptClaimInput,
	OrganizationAttemptError,
	OrganizationAttemptIdentity,
} from "@tedix/db/queries/durable-sqlite/organization-attempt-rpc";
import { ORGANIZATION_ATTEMPT_CLAIM_TTL_MS } from "@tedix/db/queries/durable-sqlite/organization-attempt-rpc";

export const ATTEMPT_LEASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS attempt_leases (
	work_item_id TEXT PRIMARY KEY NOT NULL,
	fence TEXT NOT NULL,
	state TEXT NOT NULL,
	attempt_id TEXT,
	executor_type TEXT NOT NULL,
	executor_id TEXT NOT NULL,
	session_id TEXT,
	external_session_key TEXT,
	expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attempt_receipts (
	attempt_id TEXT PRIMARY KEY NOT NULL,
	work_item_id TEXT NOT NULL,
	identity TEXT NOT NULL,
	outcome TEXT NOT NULL,
	receipt TEXT NOT NULL
);
`;

type LeaseRow = {
	work_item_id: string;
	fence: string;
	state: "claiming" | "active" | "settled";
	attempt_id: string | null;
	executor_type: string;
	executor_id: string;
	session_id: string | null;
	external_session_key: string | null;
	expires_at: string;
};

export class AttemptLeaseError extends Error {
	constructor(readonly detail: OrganizationAttemptError) {
		super(detail.message);
	}
}

function refuse(code: "NOT_READY" | "STALE_ATTEMPT", message: string): never {
	throw new AttemptLeaseError({
		name: "WorkFactoryError",
		code,
		message: `${code}: ${message}`,
	});
}

export function readLease(sql: SqlStorage, workItemId: string) {
	return (
		sql
			.exec<LeaseRow>(
				"SELECT * FROM attempt_leases WHERE work_item_id = ?",
				workItemId,
			)
			.toArray()[0] ?? null
	);
}

export function sameIdentity(
	row: LeaseRow,
	identity: {
		executorType: string;
		executorId: string;
		sessionId?: string;
		externalSessionKey?: string;
	},
) {
	return (
		row.executor_type === identity.executorType &&
		row.executor_id === identity.executorId &&
		row.session_id === (identity.sessionId ?? null) &&
		row.external_session_key === (identity.externalSessionKey ?? null)
	);
}

/** True while this row still blocks another claim, judged by `now` alone. */
export function leaseHoldsSlot(row: LeaseRow, now: string) {
	return row.state !== "settled" && row.expires_at > now;
}

/**
 * Take the lease fence for one Work Item. A live claim or active lease held by
 * anyone refuses the caller; an expired, settled or released row is replaced
 * with a fresh fence. `holderEnded` lets the caller confirm, against the
 * shared store, that an unexpired active holder has already ended.
 */
export function claimLease(
	sql: SqlStorage,
	input: OrganizationAttemptClaimInput,
	holderEnded: boolean,
) {
	const row = readLease(sql, input.workItemId);
	if (row && leaseHoldsSlot(row, input.now) && !holderEnded)
		refuse("NOT_READY", "Attempt lost the active-slot race");
	const fence = crypto.randomUUID();
	const expiresAt = new Date(
		Date.parse(input.now) + ORGANIZATION_ATTEMPT_CLAIM_TTL_MS,
	).toISOString();
	sql.exec(
		`INSERT INTO attempt_leases VALUES (?, ?, 'claiming', NULL, ?, ?, ?, ?, ?)
		ON CONFLICT (work_item_id) DO UPDATE SET fence = excluded.fence,
			state = 'claiming', attempt_id = NULL, executor_type = excluded.executor_type,
			executor_id = excluded.executor_id, session_id = excluded.session_id,
			external_session_key = excluded.external_session_key,
			expires_at = excluded.expires_at`,
		input.workItemId,
		fence,
		input.executorType,
		input.executorId,
		input.sessionId ?? null,
		input.externalSessionKey ?? null,
		expiresAt,
	);
	return fence;
}

export function confirmLease(
	sql: SqlStorage,
	input: {
		workItemId: string;
		fence: string;
		attemptId: string;
		expiresAt: string;
	},
) {
	const done = sql.exec(
		`UPDATE attempt_leases SET state = 'active', attempt_id = ?, expires_at = ?
		WHERE work_item_id = ? AND fence = ? AND state = 'claiming'`,
		input.attemptId,
		input.expiresAt,
		input.workItemId,
		input.fence,
	);
	if (done.rowsWritten !== 1)
		refuse("STALE_ATTEMPT", "This Attempt claim is no longer authoritative");
}

export function releaseLease(
	sql: SqlStorage,
	input: { workItemId: string; fence: string },
) {
	return (
		sql.exec(
			"DELETE FROM attempt_leases WHERE work_item_id = ? AND fence = ? AND state = 'claiming'",
			input.workItemId,
			input.fence,
		).rowsWritten === 1
	);
}

/**
 * A caller holding an Attempt other than the one the lease names is stale.
 * No row, or a claim whose Attempt is not yet bound, leaves the decision to
 * the shared store, which stays the final fence.
 */
export function assertCurrentHolder(
	sql: SqlStorage,
	input: OrganizationAttemptIdentity & {
		workItemId: string;
		attemptId: string;
	},
) {
	const row = readLease(sql, input.workItemId);
	if (!row || row.attempt_id === null) return row;
	if (row.attempt_id !== input.attemptId || !sameIdentity(row, input))
		refuse(
			"STALE_ATTEMPT",
			`Attempt ${input.attemptId} is no longer authoritative`,
		);
	return row;
}

/**
 * A lease bound to another Attempt makes a caller naming this one stale,
 * whoever the caller is. A pause may come from someone other than the holder.
 * A claim not yet confirmed is refused: confirmation would overwrite the
 * pause hold with the start lease's expiry and free reservations early.
 */
export function assertLeaseNamesAttempt(
	sql: SqlStorage,
	workItemId: string,
	attemptId: string,
) {
	const row = readLease(sql, workItemId);
	if (row?.state === "claiming")
		refuse("NOT_READY", `Attempt ${attemptId} has not finished starting`);
	if (row?.attempt_id != null && row.attempt_id !== attemptId)
		refuse("STALE_ATTEMPT", `Attempt ${attemptId} is no longer authoritative`);
}

export function extendLease(
	sql: SqlStorage,
	workItemId: string,
	attemptId: string,
	expiresAt: string,
) {
	sql.exec(
		"UPDATE attempt_leases SET expires_at = ? WHERE work_item_id = ? AND attempt_id = ? AND state = 'active'",
		expiresAt,
		workItemId,
		attemptId,
	);
}

export function endLease(
	sql: SqlStorage,
	workItemId: string,
	attemptId: string,
) {
	sql.exec(
		"UPDATE attempt_leases SET state = 'settled' WHERE work_item_id = ? AND attempt_id = ?",
		workItemId,
		attemptId,
	);
}
