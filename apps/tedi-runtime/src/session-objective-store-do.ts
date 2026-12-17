/**
 * DO-local store for one tedi's session state and objectives.
 *
 * Wave 4B1 moves the write authority for `tedi_session_states` and
 * `tedi_objectives` rows to the tedi's own Durable Object SQLite. This module
 * is the store only: D1/Postgres rows stay the source until a separate guarded
 * migration copies and verifies them. Roles, entrustments and secret values are
 * not stored here.
 *
 * Three guarantees, each checked on every call before any read or write:
 * - Wrong tedi: the store is bound to one `{orgId, tediId}`; a caller naming
 *   another tedi or organization is denied.
 * - Stale entitlement: the caller presents the entitlement epoch it was
 *   admitted under. An epoch below the highest one this DO has accepted, or an
 *   expired grant, is denied. `raiseEntitlementFloor` lets a revocation take
 *   effect before the next admitted call arrives.
 * - Replay: every mutation carries an operation id. Replaying it after a
 *   restart returns the first result and changes nothing, so an at-least-once
 *   retry cannot double-apply.
 */

import type { DoSqlRunner } from "./brain-bridge-do";

export type SessionObjectiveDenial =
	| "wrong_tedi"
	| "wrong_organization"
	| "stale_entitlement"
	| "expired_entitlement"
	| "operation_conflict";

export class SessionObjectiveDeniedError extends Error {
	constructor(readonly code: SessionObjectiveDenial) {
		super(`Session/objective access denied: ${code}`);
		this.name = "SessionObjectiveDeniedError";
	}
}

/** Who is calling, and the entitlement it was admitted under. */
export interface SessionObjectiveAccess {
	orgId: string;
	tediId: string;
	/** Monotonic entitlement epoch from the API admission that sent this call. */
	entitlementEpoch: number;
	/** Epoch ms after which the admission no longer holds. */
	entitlementExpiresAt: number;
}

export interface SessionStateRow {
	userId: string;
	sessionKey: string;
	title: string | null;
	pinnedAt: string | null;
	deletedAt: string | null;
	lastSeenAt: number | null;
	updatedAt: string;
}

export interface SessionStatePatch {
	title?: string | null;
	pinned?: boolean;
	deleted?: boolean;
	lastSeenAt?: number | null;
}

export interface ObjectiveRow {
	id: string;
	title: string;
	description: string | null;
	status: string;
	priority: number;
	/** JSON text of the remaining objective fields (approach, constraints, budget...). */
	body: string;
	createdAt: string;
	updatedAt: string;
}

export interface ObjectiveInput {
	id: string;
	title: string;
	description?: string | null;
	status?: string;
	priority?: number;
	body?: Record<string, unknown>;
}

interface SessionSqlRow {
	user_id: string;
	session_key: string;
	title: string | null;
	pinned_at: string | null;
	deleted_at: string | null;
	last_seen_at: number | null;
	updated_at: string;
}

interface ObjectiveSqlRow {
	id: string;
	title: string;
	description: string | null;
	status: string;
	priority: number;
	body: string;
	created_at: string;
	updated_at: string;
}

const sessionRow = (r: SessionSqlRow): SessionStateRow => ({
	userId: r.user_id,
	sessionKey: r.session_key,
	title: r.title,
	pinnedAt: r.pinned_at,
	deletedAt: r.deleted_at,
	lastSeenAt: r.last_seen_at,
	updatedAt: r.updated_at,
});

const objectiveRow = (r: ObjectiveSqlRow): ObjectiveRow => ({
	id: r.id,
	title: r.title,
	description: r.description,
	status: r.status,
	priority: r.priority,
	body: r.body,
	createdAt: r.created_at,
	updatedAt: r.updated_at,
});

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;

function clampListLimit(limit: number): number {
	return Number.isFinite(limit)
		? Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(limit)))
		: DEFAULT_LIST_LIMIT;
}

export class DoSessionObjectiveStore {
	private schemaReady = false;

	constructor(
		private readonly runner: DoSqlRunner,
		private readonly owner: { orgId: string; tediId: string },
	) {}

	private ensureSchema(): void {
		if (this.schemaReady) return;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS agent_session_states (
				user_id TEXT NOT NULL,
				session_key TEXT NOT NULL,
				title TEXT,
				pinned_at TEXT,
				deleted_at TEXT,
				last_seen_at INTEGER,
				updated_at TEXT NOT NULL,
				PRIMARY KEY (user_id, session_key)
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS agent_objectives (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				description TEXT,
				status TEXT NOT NULL,
				priority INTEGER NOT NULL,
				body TEXT NOT NULL,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS agent_session_objective_ops (
				op_id TEXT PRIMARY KEY,
				fingerprint TEXT NOT NULL,
				result TEXT NOT NULL
			)
		`;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS agent_entitlement_floor (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				epoch INTEGER NOT NULL
			)
		`;
		this.schemaReady = true;
	}

	/** Deny before touching data; accept raises the persisted epoch floor. */
	private admit(access: SessionObjectiveAccess, now: number): void {
		this.ensureSchema();
		if (access.orgId !== this.owner.orgId)
			throw new SessionObjectiveDeniedError("wrong_organization");
		if (access.tediId !== this.owner.tediId)
			throw new SessionObjectiveDeniedError("wrong_tedi");
		const floor = this.floor();
		if (access.entitlementEpoch < floor)
			throw new SessionObjectiveDeniedError("stale_entitlement");
		if (access.entitlementExpiresAt <= now)
			throw new SessionObjectiveDeniedError("expired_entitlement");
		if (access.entitlementEpoch > floor) this.setFloor(access.entitlementEpoch);
	}

	private floor(): number {
		const rows = this.runner.sql<{ epoch: number }>`
			SELECT epoch FROM agent_entitlement_floor WHERE id = 1
		`;
		return rows[0]?.epoch ?? 0;
	}

	private setFloor(epoch: number): void {
		this.runner.sql`
			INSERT INTO agent_entitlement_floor (id, epoch) VALUES (1, ${epoch})
			ON CONFLICT (id) DO UPDATE SET epoch = MAX(epoch, excluded.epoch)
		`;
	}

	/** Make a revocation bite immediately: later calls below `epoch` are denied. */
	raiseEntitlementFloor(epoch: number): void {
		this.ensureSchema();
		this.setFloor(epoch);
	}

	/**
	 * Run a mutation once per operation id. Same id and same request replays the
	 * stored result; the same id with a different request is a conflict.
	 */
	private once<T>(
		opId: string,
		request: unknown,
		apply: () => T,
	): { value: T; replayed: boolean } {
		const fingerprint = JSON.stringify(request);
		const prior = this.runner.sql<{ fingerprint: string; result: string }>`
			SELECT fingerprint, result FROM agent_session_objective_ops
			WHERE op_id = ${opId}
		`[0];
		if (prior) {
			if (prior.fingerprint !== fingerprint)
				throw new SessionObjectiveDeniedError("operation_conflict");
			return { value: JSON.parse(prior.result) as T, replayed: true };
		}
		const value = apply();
		this.runner.sql`
			INSERT INTO agent_session_objective_ops (op_id, fingerprint, result)
			VALUES (${opId}, ${fingerprint}, ${JSON.stringify(value ?? null)})
		`;
		return { value, replayed: false };
	}

	listSessionStates(
		access: SessionObjectiveAccess,
		userId: string,
		now = Date.now(),
		limit = DEFAULT_LIST_LIMIT,
	): SessionStateRow[] {
		this.admit(access, now);
		return this.runner.sql<SessionSqlRow>`
				SELECT * FROM agent_session_states
				WHERE user_id = ${userId} AND deleted_at IS NULL
				ORDER BY pinned_at IS NULL, pinned_at DESC, updated_at DESC
				LIMIT ${clampListLimit(limit)}
			`.map(sessionRow);
	}

	updateSessionState(
		access: SessionObjectiveAccess,
		input: {
			opId: string;
			userId: string;
			sessionKey: string;
			patch: SessionStatePatch;
		},
		now = Date.now(),
	): { state: SessionStateRow; replayed: boolean } {
		this.admit(access, now);
		const { value, replayed } = this.once(
			input.opId,
			{ k: "session", ...input },
			() => {
				const at = new Date(now).toISOString();
				const p = input.patch;
				const existing = this.runner.sql<SessionSqlRow>`
					SELECT * FROM agent_session_states
					WHERE user_id = ${input.userId} AND session_key = ${input.sessionKey}
				`[0];
				const next = {
					title: p.title !== undefined ? p.title : (existing?.title ?? null),
					pinned_at:
						p.pinned === undefined
							? (existing?.pinned_at ?? null)
							: p.pinned
								? at
								: null,
					deleted_at:
						p.deleted === undefined
							? (existing?.deleted_at ?? null)
							: p.deleted
								? at
								: null,
					last_seen_at:
						p.lastSeenAt !== undefined
							? p.lastSeenAt
							: (existing?.last_seen_at ?? null),
				};
				this.runner.sql`
					INSERT INTO agent_session_states
						(user_id, session_key, title, pinned_at, deleted_at, last_seen_at, updated_at)
					VALUES (${input.userId}, ${input.sessionKey}, ${next.title}, ${next.pinned_at},
						${next.deleted_at}, ${next.last_seen_at}, ${at})
					ON CONFLICT (user_id, session_key) DO UPDATE SET
						title = excluded.title,
						pinned_at = excluded.pinned_at,
						deleted_at = excluded.deleted_at,
						last_seen_at = excluded.last_seen_at,
						updated_at = excluded.updated_at
				`;
				return sessionRow({
					user_id: input.userId,
					session_key: input.sessionKey,
					...next,
					updated_at: at,
				});
			},
		);
		return { state: value, replayed };
	}

	listObjectives(
		access: SessionObjectiveAccess,
		now = Date.now(),
		limit = DEFAULT_LIST_LIMIT,
	): ObjectiveRow[] {
		this.admit(access, now);
		return this.runner.sql<ObjectiveSqlRow>`
				SELECT * FROM agent_objectives ORDER BY priority ASC, id ASC
				LIMIT ${clampListLimit(limit)}
			`.map(objectiveRow);
	}

	/** Create or replace one objective by id. */
	upsertObjective(
		access: SessionObjectiveAccess,
		input: { opId: string; objective: ObjectiveInput },
		now = Date.now(),
	): { objective: ObjectiveRow; replayed: boolean } {
		this.admit(access, now);
		const { value, replayed } = this.once(
			input.opId,
			{ k: "objective", ...input },
			() => {
				const at = new Date(now).toISOString();
				const o = input.objective;
				const body = JSON.stringify(o.body ?? {});
				this.runner.sql`
					INSERT INTO agent_objectives
						(id, title, description, status, priority, body, created_at, updated_at)
					VALUES (${o.id}, ${o.title}, ${o.description ?? null}, ${o.status ?? "active"},
						${o.priority ?? 0}, ${body}, ${at}, ${at})
					ON CONFLICT (id) DO UPDATE SET
						title = excluded.title,
						description = excluded.description,
						status = excluded.status,
						priority = excluded.priority,
						body = excluded.body,
						updated_at = excluded.updated_at
				`;
				const row = this.runner.sql<ObjectiveSqlRow>`
					SELECT * FROM agent_objectives WHERE id = ${o.id}
				`[0];
				return objectiveRow(row as ObjectiveSqlRow);
			},
		);
		return { objective: value, replayed };
	}
}
