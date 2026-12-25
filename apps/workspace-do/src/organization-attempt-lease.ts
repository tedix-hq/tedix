import type {
	OrganizationAttemptClaimInput,
	OrganizationAttemptError,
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
