import { randomUUID } from "node:crypto";
import type { PgQuery } from "../../../scripts/db/core-copy.ts";
import { RolloutError } from "./schema-rollout.ts";

export interface SchemaLockReleaseOptions {
	ownerId: string;
	verifiedQuiescent: true;
}

/**
 * Fail-closed parser for POST /schema/lock/release bodies. Requires exact JSON
 * object {"ownerId": "<non-empty trimmed string>", "verifiedQuiescent": true}
 * with no unknown keys.
 */
export function parseSchemaLockReleaseBody(
	rawBody: string,
): SchemaLockReleaseOptions {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		throw new RolloutError(
			'malformed JSON body; expected {"ownerId": "...", "verifiedQuiescent": true}',
			400,
		);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new RolloutError(
			'body must be {"ownerId": "...", "verifiedQuiescent": true}',
			400,
		);
	}
	const record = parsed as Record<string, unknown>;
	const keys = Object.keys(record);
	if (
		keys.length !== 2 ||
		!keys.includes("ownerId") ||
		!keys.includes("verifiedQuiescent") ||
		typeof record.ownerId !== "string" ||
		record.ownerId.length === 0 ||
		record.ownerId !== record.ownerId.trim() ||
		record.verifiedQuiescent !== true
	) {
		throw new RolloutError(
			'body must be {"ownerId": "<non-empty owner id>", "verifiedQuiescent": true}',
			400,
		);
	}
	return {
		ownerId: record.ownerId,
		verifiedQuiescent: true,
	};
}

export const SCHEMA_LOCK_NAME = "core_copy_schema_rollout";
const DEFAULT_LEASE_TTL_MS = 5 * 60_000;

export interface SchemaLockHandle {
	ownerId: string;
	renew(): Promise<void>;
}

export interface SchemaLockState {
	ownerId: string;
	mode: string;
	acquiredAt: string;
	expiresAt: string;
	expired: boolean;
}

export interface ActiveIndexBuildState {
	schema: string | null;
	indexName: string | null;
	phase: string;
}

export interface ActiveDdlBackendState {
	pid: number;
	state: string | null;
	query: string;
}

export interface SchemaLockInspection {
	lock: SchemaLockState | null;
	activeIndexBuilds: ActiveIndexBuildState[];
	activeDdlBackends: ActiveDdlBackendState[];
}

export type SchemaLockReleaseResult =
	| {
			released: true;
			ownerId: string;
			mode: string;
			acquiredAt: string;
			expiresAt: string;
	  }
	| {
			released: false;
			reason: "no_lock";
	  };

async function listActiveIndexBuilds(
	query: PgQuery,
): Promise<ActiveIndexBuildState[]> {
	const result = await query(
		`SELECT n.nspname AS schema, c.relname AS index_name, p.phase
		FROM pg_stat_progress_create_index p
		LEFT JOIN pg_class c ON c.oid = p.index_relid
		LEFT JOIN pg_namespace n ON n.oid = c.relnamespace`,
		[],
	);
	return result.rows.map((row) => ({
		schema:
			row.schema === null || row.schema === undefined
				? null
				: String(row.schema),
		indexName:
			row.index_name === null || row.index_name === undefined
				? null
				: String(row.index_name),
		phase: String(row.phase ?? "unknown"),
	}));
}

/**
 * PostgreSQL POSIX ARE (case-insensitive via `~*`) matching active schema DDL
 * queries in `pg_stat_activity`. Uses `\y` (word boundary in PostgreSQL regexes;
 * `\b` is ASCII backspace in POSIX ARE).
 */
export const ACTIVE_DDL_QUERY_PATTERN =
	"^(\\s*(--[^\\n]*\\n|/\\*.*?\\*/))*\\s*(begin\\s*;\\s*)?(set\\s+(local\\s+)?[^;]*;\\s*)*(create\\s+(unique\\s+)?index|create\\s+(or\\s+replace\\s+)?(extension|table|function|trigger)|alter\\s+(table|index|function|trigger)|drop\\s+(index|table|extension|function|trigger)|reindex)\\y";

async function listActiveDdlBackends(
	query: PgQuery,
): Promise<ActiveDdlBackendState[]> {
	const result = await query(
		`SELECT pid, state, left(query, 200) AS query
		FROM pg_stat_activity
		WHERE pid <> pg_backend_pid()
			AND datname = current_database()
			AND backend_type = 'client backend'
			AND state IS DISTINCT FROM 'idle'
			AND query ~* $1`,
		[ACTIVE_DDL_QUERY_PATTERN],
	);
	return result.rows.map((row) => ({
		pid: Number(row.pid),
		state:
			row.state === null || row.state === undefined ? null : String(row.state),
		query: String(row.query ?? ""),
	}));
}

async function readSchemaLockRow(
	query: PgQuery,
): Promise<SchemaLockState | null> {
	const exists = await query(
		`SELECT to_regclass('core_copy_schema_locks') AS t`,
		[],
	);
	if (!exists.rows[0]?.t) return null;
	const holder = await query(
		`SELECT mode, owner_id, acquired_at, expires_at, (expires_at <= now()) AS expired
		FROM core_copy_schema_locks
		WHERE lock_name = $1`,
		[SCHEMA_LOCK_NAME],
	);
	const row = holder.rows[0];
	if (!row) return null;
	return {
		ownerId: String(row.owner_id),
		mode: String(row.mode),
		acquiredAt: String(row.acquired_at),
		expiresAt: String(row.expires_at),
		expired: row.expired === true,
	};
}

/**
 * Read-only inspection of the schema rollout lock and Postgres DDL activity,
 * used by the owner to verify quiescence before explicitly releasing a stuck lock.
 */
export async function inspectSchemaRolloutLock(
	query: PgQuery,
): Promise<SchemaLockInspection> {
	const lock = await readSchemaLockRow(query);
	const activeIndexBuilds = await listActiveIndexBuilds(query);
	const activeDdlBackends = await listActiveDdlBackends(query);
	return { lock, activeIndexBuilds, activeDdlBackends };
}

function throwIfActiveIndexBuilds(builds: ActiveIndexBuildState[]): void {
	if (builds.length === 0) return;
	const first = builds[0]!;
	const target =
		first.schema && first.indexName
			? `${first.schema}.${first.indexName}`
			: (first.indexName ?? "unknown index");
	throw new RolloutError(
		`Cannot release schema rollout lock while a CREATE INDEX build is still active ` +
			`(${target}, phase ${first.phase})`,
		409,
	);
}

function throwIfActiveDdlBackends(backends: ActiveDdlBackendState[]): void {
	if (backends.length === 0) return;
	const first = backends[0]!;
	throw new RolloutError(
		`Cannot release schema rollout lock while schema DDL is still active ` +
			`(pid ${first.pid}, state ${String(first.state)})`,
		409,
	);
}

function throwIfLockNotReleasable(
	lock: SchemaLockState,
	requestedOwnerId: string,
): void {
	if (lock.ownerId !== requestedOwnerId) {
		throw new RolloutError(
			`Schema rollout lock is held by a different owner ` +
				`(actual: ${lock.ownerId}; requested: ${requestedOwnerId})`,
			409,
		);
	}
	if (!lock.expired) {
		throw new RolloutError(
			`Cannot release schema rollout lock while owner ${lock.ownerId} still holds an active lease ` +
				`(expires ${lock.expiresAt})`,
			409,
		);
	}
}

/**
 * Explicit owner recovery for an expired, stuck schema rollout lock after
 * verified quiescence. Requires the exact ownerId and verifiedQuiescent: true,
 * and atomically refuses to release while the lease is still fresh/renewed or
 * any index build or active schema DDL backend is observed in Postgres.
 */
export async function releaseSchemaRolloutLock(
	query: PgQuery,
	options: SchemaLockReleaseOptions,
): Promise<SchemaLockReleaseResult> {
	if (
		typeof options.ownerId !== "string" ||
		options.ownerId.length === 0 ||
		options.ownerId !== options.ownerId.trim() ||
		options.verifiedQuiescent !== true
	) {
		throw new RolloutError(
			'explicit lock recovery requires {"ownerId": "<non-empty owner id>", "verifiedQuiescent": true}',
			400,
		);
	}
	throwIfActiveIndexBuilds(await listActiveIndexBuilds(query));
	throwIfActiveDdlBackends(await listActiveDdlBackends(query));
	const existing = await readSchemaLockRow(query);
	if (!existing) {
		return { released: false, reason: "no_lock" };
	}
	throwIfLockNotReleasable(existing, options.ownerId);

	const deleted = await query(
		`DELETE FROM core_copy_schema_locks
		WHERE lock_name = $1
			AND owner_id = $2
			AND expires_at <= now()
			AND NOT EXISTS (
				SELECT 1 FROM pg_stat_progress_create_index
			)
			AND NOT EXISTS (
				SELECT 1
				FROM pg_stat_activity
				WHERE pid <> pg_backend_pid()
					AND datname = current_database()
					AND backend_type = 'client backend'
					AND state IS DISTINCT FROM 'idle'
					AND query ~* $3
			)
		RETURNING owner_id, mode, acquired_at, expires_at`,
		[SCHEMA_LOCK_NAME, options.ownerId, ACTIVE_DDL_QUERY_PATTERN],
	);
	const row = deleted.rows[0];
	if (!row) {
		throwIfActiveIndexBuilds(await listActiveIndexBuilds(query));
		throwIfActiveDdlBackends(await listActiveDdlBackends(query));
		const after = await readSchemaLockRow(query);
		if (!after) {
			return { released: false, reason: "no_lock" };
		}
		throwIfLockNotReleasable(after, options.ownerId);
		throw new RolloutError(
			`Schema rollout lock for owner ${options.ownerId} could not be released safely; inspect lock state and retry`,
			409,
		);
	}
	return {
		released: true,
		ownerId: String(row.owner_id),
		mode: String(row.mode),
		acquiredAt: String(row.acquired_at),
		expiresAt: String(row.expires_at),
	};
}

async function acquireSchemaRolloutLock(
	query: PgQuery,
	mode: "ordinary" | "scoped",
	ownerId: string,
	leaseTtlMs: number,
): Promise<void> {
	await query(
		`CREATE TABLE IF NOT EXISTS core_copy_schema_locks (
			lock_name text PRIMARY KEY,
			owner_id text NOT NULL,
			mode text NOT NULL,
			acquired_at timestamptz NOT NULL DEFAULT now(),
			expires_at timestamptz NOT NULL
		)`,
		[],
	);
	const acquired = await query(
		`INSERT INTO core_copy_schema_locks (lock_name, owner_id, mode, acquired_at, expires_at)
		VALUES ($1, $2, $3, now(), now() + ($4::bigint * interval '1 millisecond'))
		ON CONFLICT (lock_name) DO NOTHING
		RETURNING owner_id`,
		[SCHEMA_LOCK_NAME, ownerId, mode, leaseTtlMs],
	);
	if (acquired.rows[0]?.owner_id !== ownerId) {
		const row = await readSchemaLockRow(query);
		if (row?.expired) {
			throw new RolloutError(
				`Another schema rollout holds the lease (held by ${row.mode} rollout ${row.ownerId}, ` +
					`acquired ${row.acquiredAt}, expired ${row.expiresAt}); automatic takeover on elapsed time ` +
					`is disabled because long-running DDL may still be in flight. Verify quiescence and ` +
					`explicitly release owner ${row.ownerId} before retrying`,
				409,
			);
		}
		const detail = row
			? ` (held by ${row.mode} rollout ${row.ownerId} until ${row.expiresAt})`
			: "";
		throw new RolloutError(
			`Another schema rollout holds the lease${detail}; retry after it finishes`,
			409,
		);
	}
}

async function renewSchemaRolloutLock(
	query: PgQuery,
	ownerId: string,
	leaseTtlMs: number,
): Promise<void> {
	const renewed = await query(
		`UPDATE core_copy_schema_locks
			SET expires_at = now() + ($3::bigint * interval '1 millisecond')
			WHERE lock_name = $1 AND owner_id = $2
			RETURNING owner_id`,
		[SCHEMA_LOCK_NAME, ownerId, leaseTtlMs],
	);
	if (renewed.rows[0]?.owner_id !== ownerId) {
		throw new RolloutError(
			"Schema rollout lease was lost before completion; aborting",
			409,
		);
	}
}

/**
 * Hyperdrive-compatible cross-path exclusion lock stored as a single Postgres
 * lock row. Both ordinary applySchema and scoped applySchemaScoped acquire
 * this lock before touching the ledger or running DDL.
 *
 * Expiry alone never admits a second caller: a long-running DDL statement
 * (such as CREATE INDEX CONCURRENTLY) may outlast the nominal lease window,
 * so the lock remains held until the owner finishes or an operator explicitly
 * releases it after verifying quiescence.
 */
export async function withSchemaRolloutLock<T>(
	query: PgQuery,
	mode: "ordinary" | "scoped",
	run: (lock: SchemaLockHandle) => Promise<T>,
	options: { leaseTtlMs?: number } = {},
): Promise<T> {
	const leaseTtlMs = Math.max(
		1_000,
		Math.trunc(options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS),
	);
	const ownerId = randomUUID();
	await acquireSchemaRolloutLock(query, mode, ownerId, leaseTtlMs);
	const renew = () => renewSchemaRolloutLock(query, ownerId, leaseTtlMs);
	try {
		return await run({ ownerId, renew });
	} finally {
		await query(
			`DELETE FROM core_copy_schema_locks WHERE lock_name = $1 AND owner_id = $2`,
			[SCHEMA_LOCK_NAME, ownerId],
		).catch(() => undefined);
	}
}
