import type {
	OrganizationAgentSessionIdentity,
	OrganizationAgentSessionState,
	OrganizationResourceClaim,
	OrganizationResourceReserveInput,
} from "@tedix/db/queries/durable-sqlite/organization-work-state-rpc";
import { AttemptLeaseError, readLease } from "./organization-attempt-lease";

export const WORK_STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS resource_reservations (
	work_item_id TEXT NOT NULL,
	resource_key TEXT NOT NULL,
	fence TEXT NOT NULL,
	pool_id TEXT NOT NULL,
	quantity INTEGER NOT NULL,
	expires_at TEXT NOT NULL,
	PRIMARY KEY (work_item_id, resource_key)
);
CREATE INDEX IF NOT EXISTS resource_reservations_by_key
	ON resource_reservations (resource_key, expires_at);
CREATE TABLE IF NOT EXISTS agent_sessions (
	principal_id TEXT NOT NULL,
	session_id TEXT NOT NULL,
	state TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (principal_id, session_id)
);
`;

function refuse(code: "NOT_READY" | "STALE_ATTEMPT", message: string): never {
	throw new AttemptLeaseError({
		name: "WorkFactoryError",
		code,
		message: `${code}: ${message}`,
	});
}

/**
 * Reserve every resource for the Work Item's current lease, or none. The
 * caller must hold the live fence; a competing Work Item that already holds
 * the capacity refuses the whole call. Calling again with the same fence
 * replaces the caller's own rows. Call inside a storage transaction.
 */
export function reserveResources(
	sql: SqlStorage,
	input: OrganizationResourceReserveInput,
) {
	const lease = readLease(sql, input.workItemId);
	if (
		!lease ||
		lease.fence !== input.fence ||
		lease.state === "settled" ||
		lease.expires_at <= input.now
	)
		refuse("STALE_ATTEMPT", "This Attempt claim is no longer authoritative");

	const resources = new Map<string, OrganizationResourceClaim>();
	for (const resource of input.resources) {
		const existing = resources.get(resource.resourceKey);
		if (existing && existing.poolId !== resource.poolId)
			refuse(
				"NOT_READY",
				`Resource ${resource.resourceKey} has conflicting pools`,
			);
		resources.set(
			resource.resourceKey,
			existing
				? {
						...existing,
						quantity: existing.quantity + resource.quantity,
						capacity: Math.min(existing.capacity, resource.capacity),
					}
				: resource,
		);
	}
	for (const resource of resources.values()) {
		const held = sql
			.exec<{ total: number }>(
				`SELECT COALESCE(SUM(quantity), 0) AS total FROM resource_reservations
				WHERE resource_key = ? AND work_item_id != ? AND expires_at > ?`,
				resource.resourceKey,
				input.workItemId,
				input.now,
			)
			.one().total;
		if (held + resource.quantity > resource.capacity)
			refuse(
				"NOT_READY",
				`Resource ${resource.resourceKey} is reserved by a competing Attempt`,
			);
	}
	sql.exec(
		"DELETE FROM resource_reservations WHERE work_item_id = ?",
		input.workItemId,
	);
	for (const resource of resources.values())
		sql.exec(
			"INSERT INTO resource_reservations VALUES (?, ?, ?, ?, ?, ?)",
			input.workItemId,
			resource.resourceKey,
			input.fence,
			resource.poolId,
			resource.quantity,
			input.expiresAt,
		);
	return resources.size;
}

/** Move a Work Item's reservations to the lease's new expiry, under its fence. */
export function extendResources(
	sql: SqlStorage,
	workItemId: string,
	fence: string,
	expiresAt: string,
) {
	sql.exec(
		"UPDATE resource_reservations SET expires_at = ? WHERE work_item_id = ? AND fence = ?",
		expiresAt,
		workItemId,
		fence,
	);
}

/** Drop a Work Item's reservations; with a fence, only that fence's rows. */
export function releaseResources(
	sql: SqlStorage,
	workItemId: string,
	fence?: string,
) {
	if (fence)
		sql.exec(
			"DELETE FROM resource_reservations WHERE work_item_id = ? AND fence = ?",
			workItemId,
			fence,
		);
	else
		sql.exec(
			"DELETE FROM resource_reservations WHERE work_item_id = ?",
			workItemId,
		);
}

export function readSessionState(
	sql: SqlStorage,
	input: OrganizationAgentSessionIdentity,
) {
	return (
		sql
			.exec<{ state: OrganizationAgentSessionState }>(
				"SELECT state FROM agent_sessions WHERE principal_id = ? AND session_id = ?",
				input.principalId,
				input.sessionId,
			)
			.toArray()[0]?.state ?? null
	);
}

/** Ended and revoked are final: a later report never reopens a session. */
export function recordSession(
	sql: SqlStorage,
	input: OrganizationAgentSessionIdentity & {
		state: "active" | "ended";
		now: string;
	},
) {
	sql.exec(
		`INSERT INTO agent_sessions VALUES (?, ?, ?, ?)
		ON CONFLICT (principal_id, session_id) DO UPDATE SET
			state = excluded.state, updated_at = excluded.updated_at
		WHERE agent_sessions.state = 'active'`,
		input.principalId,
		input.sessionId,
		input.state,
		input.now,
	);
	return readSessionState(sql, input)!;
}

export function revokeSession(
	sql: SqlStorage,
	input: OrganizationAgentSessionIdentity & { now: string },
) {
	sql.exec(
		`INSERT INTO agent_sessions VALUES (?, ?, 'revoked', ?)
		ON CONFLICT (principal_id, session_id) DO UPDATE SET
			state = 'revoked', updated_at = excluded.updated_at`,
		input.principalId,
		input.sessionId,
		input.now,
	);
}
