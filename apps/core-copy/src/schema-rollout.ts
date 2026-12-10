/**
 * Guarded additive rollout for predeclared drizzle-pg migrations. POST /schema
 * with {"only": [...]} applies only explicitly reviewed migrations bound to
 * immutable SHA-256 digests from the certified CORE_COPY_MIGRATIONS manifest:
 * the names are stable operation IDs and the SQL always comes from the
 * embedded manifest, never from the request.
 *
 * Guards:
 * - Every requested migration must appear in REVIEWED_ADDITIVE_MIGRATIONS and
 *   its manifest SQL must match the pinned SHA-256 digest verbatim.
 * - Every statement must classify as one of: CREATE [UNIQUE] INDEX, CREATE
 *   EXTENSION, a plain CREATE TABLE "<name>" (...), or ALTER TABLE ... ADD
 *   CONSTRAINT ... FOREIGN KEY ... REFERENCES (never NOT VALID) on a table that
 *   an earlier statement of the same reviewed migration creates. The recall
 *   vector migration also permits a bare nullable tsvector column, a
 *   zero-argument trigger function and a row-level trigger. All statements
 *   must match their pinned expectations before any lock or DDL.
 * - Both ordinary and scoped schema paths serialize on a Hyperdrive-compatible
 *   Postgres lock row (no session advisory locks across autocommit queries).
 *   Elapsed time never transfers the lock automatically while DDL may still be
 *   in flight; recovering a stuck lock requires explicit owner release after
 *   verified quiescence.
 * - Non-concurrent statements run inside BEGIN; SET LOCAL lock_timeout; ...;
 *   COMMIT; with retries on transient lock waits; CONCURRENTLY runs as its own
 *   bare chunk outside a transaction block.
 * - Every asset (including previously ledgered migrations on replay) is
 *   validated against live Postgres catalogs: extension identity/schema/version;
 *   index readiness/validity/liveness, exact pg_get_indexdef, exact
 *   pg_get_expr(indexprs/indpred), uniqueness, and opclass + extension
 *   ownership; table kind/persistence, exact columns in order (format_type,
 *   type, nullability, pg_get_expr default, identity, generation), primary key,
 *   and no constraints beyond that key and the migration's reviewed foreign
 *   keys; foreign key convalidated plus exact pg_get_constraintdef.
 * - A healthy same-name index, an exactly matching table, or an identical
 *   validated foreign key is preserved and ledgers truthfully; an invalid,
 *   not-ready, not-live or differently-defined index, a table that differs, or
 *   a different or unvalidated constraint fails closed and is never dropped or
 *   altered, and an in-progress index build blocks the call.
 * - The ledger records only migrations actually applied, so deferred bundled
 *   migrations are never executed or written.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PgQuery } from "../../../scripts/db/core-copy.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";
import { isRetryableLockError } from "./capture.ts";

export class RolloutError extends Error {
	constructor(
		message: string,
		readonly status: number = 500,
	) {
		super(message);
	}
}

export type SchemaRequestOptions =
	| {
			mode: "ordinary";
			allowDeferred?: string[];
			deferredOnly?: string[];
			regularOnly?: true;
	  }
	| { mode: "scoped"; only: string[] };

/**
 * Fail-closed parser for POST /schema bodies. Only a truly empty body selects
 * ordinary apply; malformed JSON, whitespace-only bodies, JSON null, non-object
 * values, unknown keys, or invalid arrays always fail closed with 400.
 */
export function parseSchemaRequestBody(rawBody: string): SchemaRequestOptions {
	if (rawBody.length === 0) return { mode: "ordinary" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		throw new RolloutError(
			'malformed JSON body; expected empty body, {"only": [...]} or {"allowDeferred": [...]}',
			400,
		);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new RolloutError(
			'body must be empty, {"only": [migration name, ...]}, or {"allowDeferred": [migration name, ...]}',
			400,
		);
	}
	const record = parsed as Record<string, unknown>;
	const keys = Object.keys(record);
	const isValidNameList = (value: unknown): value is string[] =>
		Array.isArray(value) &&
		value.length > 0 &&
		value.every(
			(name): name is string =>
				typeof name === "string" && name.length > 0 && name === name.trim(),
		) &&
		new Set(value).size === value.length;

	if (keys.length === 1 && keys[0] === "regularOnly") {
		if (record.regularOnly !== true) {
			throw new RolloutError('"regularOnly" must be true', 400);
		}
		return { mode: "ordinary", regularOnly: true };
	}
	if (keys.length === 1 && keys[0] === "only" && isValidNameList(record.only)) {
		return { mode: "scoped", only: record.only };
	}
	if (
		keys.length === 1 &&
		keys[0] === "allowDeferred" &&
		isValidNameList(record.allowDeferred)
	) {
		return { mode: "ordinary", allowDeferred: record.allowDeferred };
	}
	if (
		keys.length === 1 &&
		keys[0] === "deferredOnly" &&
		isValidNameList(record.deferredOnly)
	) {
		return { mode: "ordinary", deferredOnly: record.deferredOnly };
	}
	throw new RolloutError(
		'body must be empty, {"only": [migration name, ...]}, or {"allowDeferred": [migration name, ...]}',
		400,
	);
}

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
	const renew = async () => {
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
	};
	try {
		return await run({ ownerId, renew });
	} finally {
		await query(
			`DELETE FROM core_copy_schema_locks WHERE lock_name = $1 AND owner_id = $2`,
			[SCHEMA_LOCK_NAME, ownerId],
		).catch(() => undefined);
	}
}

export interface DeferredBundledMigration {
	name: string;
	sha256: string;
	reason: string;
	/**
	 * The migration removes database objects the previous release still uses,
	 * so it runs only after the replacement code is live. Ship releases the
	 * Workers first and files an owner decision. Without this flag, a pending
	 * deferred migration holds the release.
	 */
	afterRelease?: true;
}

export const MEMORY_RECALL_VECTOR_MIGRATION =
	"20261129200100_memory-recall-vector";
const MEMORY_RECALL_VECTOR_DIGEST =
	"f2e28b53a1371f3be48b9d8ba15618b23e65fca07e1929aceda48ee6780afd89";
export const KERNEL_ARCHIVE_PILOT_MIGRATION =
	"20261129212500_kernel-archive-pilot";
export const API_KEY_JSONB_GUARDS_MIGRATION =
	"20261201184209_api-key-jsonb-guards";
export const LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION =
	"20261201190740_learning_interaction_org_summaries";
export const RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION =
	"20261202094155_restore-task-and-catalog-uniques";

/**
 * Bundled migrations held out of ordinary empty-body POST /schema until the
 * operator explicitly authorizes them. Prevents pending unrelated drops from
 * running accidentally during a guarded additive rollout.
 */
export const DEFERRED_BUNDLED_MIGRATIONS: Readonly<
	Record<string, DeferredBundledMigration>
> = Object.freeze({
	"20261129062012_work_items_delegation_root_index": Object.freeze({
		name: "20261129062012_work_items_delegation_root_index",
		sha256: "05def5c5413efedef1ce7688e5ad18fc74a02695f9d1be2dabcd4eee0847dbd8",
		reason:
			"Contains pending DROP INDEX statements deferred for separate owner review",
	}),
	"20261129124101_drop_approval_simulation_dependency_tables": Object.freeze({
		name: "20261129124101_drop_approval_simulation_dependency_tables",
		sha256: "a370735c67b8fa6f8909b26cf5aa2ef4b76b54ce0a0901e293c8c1b2ec71493e",
		reason:
			"Drops tables and a column; applied only with explicit owner authorization",
	}),
	[MEMORY_RECALL_VECTOR_MIGRATION]: Object.freeze({
		name: MEMORY_RECALL_VECTOR_MIGRATION,
		sha256: MEMORY_RECALL_VECTOR_DIGEST,
		reason:
			"Roll out through the reviewed recall vector column, trigger, and index checks",
	}),
	"20261130184500_work_review_policy_hand_in": Object.freeze({
		name: "20261130184500_work_review_policy_hand_in",
		sha256: "c00f7e7ed2cd0f8aa9e7a244afdec9187a6176ac0d0f7e47b3ebdc1c6c07cefa",
		reason:
			"Backfills review policy, holds landed unverified Work, inserts review Work and replaces admission guards; owner reviews the live row counts first",
	}),
	"20261130200000_work_review_session_independence": Object.freeze({
		name: "20261130200000_work_review_session_independence",
		sha256: "f4bb1ee015c0e6baa68890bf685a69b216f02ba0abed26253b26b43526085063",
		reason:
			"Replaces both admission guard functions and converts existing Check items to the session rule; apply after 20261130184500_work_review_policy_hand_in with the DB session",
	}),
	"20261130200619_work_review_default_none_backlog": Object.freeze({
		name: "20261130200619_work_review_default_none_backlog",
		sha256: "c58ef52190d6646ed9897ce2f8cbd8b1e99c26e3f2cb7fef10652c905b9f802b",
		reason:
			"Moves medium-risk Work to no separate check and completes the handed-in check backlog; owner reviews the live row counts first",
	}),
	[KERNEL_ARCHIVE_PILOT_MIGRATION]: Object.freeze({
		name: KERNEL_ARCHIVE_PILOT_MIGRATION,
		sha256: "da416637397bdb24a57621e459fbd7d1e0c488bc1689fed95c1d6439b5afae19",
		reason: "Create the isolated archive pilot parent only on owner approval",
	}),
	[API_KEY_JSONB_GUARDS_MIGRATION]: Object.freeze({
		name: API_KEY_JSONB_GUARDS_MIGRATION,
		sha256: "ceb9cf33a98bc3cbdc97f05739371e49c1bafc9dfbc73a3c4c083c21df536cee",
		reason: "Repair API-key metadata spill and validate the CHECK after review",
	}),
	[LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION]: Object.freeze({
		name: LEARNING_INTERACTION_ORG_SUMMARIES_MIGRATION,
		sha256: "5c7004c3ee5294e1bf475495bcaed4034389575b4ceb24b2312399627f4802a7",
		reason:
			"Install triggers on the exact learning ledger with separate operator authorization",
	}),
	[RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION]: Object.freeze({
		name: RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION,
		sha256: "6e56189dcea2451697709eb95811ec2ed39bc67fdfae500fd4c1e52f78454c57",
		reason:
			"Reconcile duplicate rows and enforce uniqueness after the Postgres cutover",
	}),
	"20261209140358_drop-wave-1c-leftover-tables": Object.freeze({
		name: "20261209140358_drop-wave-1c-leftover-tables",
		sha256: "9e344035bc168a209286dfa5641c78e2f1689f29ba6addbe3e533ecafa501177",
		reason:
			"Drops items, jobs, app_templates and the citation checkpoint; apply after the Workers that stop reading them are live",
		afterRelease: true,
	}),
	"20261210200213_drop-superseded-catalog-search-indexes": Object.freeze({
		name: "20261210200213_drop-superseded-catalog-search-indexes",
		sha256: "a842d79136ee33aa50ecd1107db8d06664fcab0c53bf1fa060fffe6038cf6375",
		reason:
			"Drops the translate() catalog search indexes; apply after a60213cbac or a descendant serves catalog search",
		afterRelease: true,
	}),
});

export interface ReviewedIndexKeyExpectation {
	pos: number;
	column: string | null;
	opclass: string;
	opclassSchema: string;
	extension: string | null;
	extensionVersion: string | null;
}

export interface ReviewedIndexExpectation {
	kind: "index";
	schema: string;
	tableSchema: string;
	table: string;
	name: string;
	method: string;
	unique: boolean;
	concurrently: boolean;
	expectedIndexDef: string;
	expectedExprs: string | null;
	expectedPred: string | null;
	expectedKeys: readonly ReviewedIndexKeyExpectation[];
}

export interface ReviewedExtensionExpectation {
	kind: "extension";
	name: string;
	schema: string;
	version: string;
}

export interface ReviewedTableColumnExpectation {
	name: string;
	/** format_type(atttypid, atttypmod) */
	dataType: string;
	udtSchema: string;
	udtName: string;
	nullable: boolean;
	/** pg_get_expr(adbin, adrelid), as information_schema.columns.column_default prints it */
	columnDefault: string | null;
	/** pg_attribute.attidentity ("" when not an identity column) */
	identity: string;
	/** pg_attribute.attgenerated ("" when not generated) */
	generated: string;
}

export interface ReviewedTableExpectation {
	kind: "table";
	schema: string;
	name: string;
	columns: readonly ReviewedTableColumnExpectation[];
	primaryKey: { name: string; columns: readonly string[] };
}

export interface ReviewedForeignKeyExpectation {
	kind: "foreignKey";
	schema: string;
	table: string;
	name: string;
	/** Exact pg_get_constraintdef(oid) output; the constraint must also be convalidated. */
	expectedDef: string;
}

/** A plain text/bigint column with an optional constant default. */
export interface ReviewedPlainColumn {
	/** format_type(atttypid, atttypmod) */
	dataType: "text" | "bigint";
	nullable: boolean;
	/** pg_get_expr(adbin, adrelid), or null for no default */
	columnDefault: string | null;
}

type ReviewedAlterTarget = {
	schema: string;
	name: string;
} & (
	| {
			kind: "addColumn";
			table: string;
			functionName?: never;
			/**
			 * Exact plain-column expectation. Absent means the original nullable
			 * tsvector recall column, which carries no default.
			 */
			column?: ReviewedPlainColumn;
	  }
	| { kind: "function"; table?: never; functionName?: never }
	| { kind: "trigger"; table: string; functionName: string }
);

type ReviewedAlterExpectation =
	| Exclude<ReviewedAlterTarget, { kind: "function" }>
	| (Extract<ReviewedAlterTarget, { kind: "function" }> & {
			/** Exact pg_get_functiondef(oid) output. */
			expectedDef: string;
	  });

export type ReviewedStatementExpectation =
	| ReviewedIndexExpectation
	| ReviewedExtensionExpectation
	| ReviewedTableExpectation
	| ReviewedForeignKeyExpectation
	| ReviewedAlterExpectation;

export interface ReviewedAdditiveMigration {
	name: string;
	sha256: string;
	statements: readonly ReviewedStatementExpectation[];
}

/**
 * Immutable allowlist of reviewed additive rollout operations pinned by exact
 * migration.sql SHA-256 digest and exact PostgreSQL 18.7 catalog expectations.
 */
export const REVIEWED_ADDITIVE_MIGRATIONS: Readonly<
	Record<string, ReviewedAdditiveMigration>
> = Object.freeze({
	[MEMORY_RECALL_VECTOR_MIGRATION]: Object.freeze({
		name: MEMORY_RECALL_VECTOR_MIGRATION,
		sha256: MEMORY_RECALL_VECTOR_DIGEST,
		statements: Object.freeze([
			Object.freeze({
				kind: "addColumn" as const,
				schema: "public",
				table: "memory_facts",
				name: "recall_vector",
			}),
			Object.freeze({
				kind: "function" as const,
				schema: "public",
				name: "set_memory_fact_recall_vector",
				expectedDef: String.raw`CREATE OR REPLACE FUNCTION public.set_memory_fact_recall_vector()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF OLD.recall_vector IS NOT NULL
            AND NEW.recall_vector IS NOT DISTINCT FROM OLD.recall_vector
            AND NEW.summary IS NOT DISTINCT FROM OLD.summary
            AND NEW.content IS NOT DISTINCT FROM OLD.content THEN
            RETURN NEW;
        END IF;
    END IF;
    NEW.recall_vector := to_tsvector('simple', coalesce(NEW.summary, '') || E'\n' || NEW.content);
    RETURN NEW;
END;
$function$
`,
			}),
			Object.freeze({
				kind: "trigger" as const,
				schema: "public",
				table: "memory_facts",
				name: "memory_facts_set_recall_vector",
				functionName: "set_memory_fact_recall_vector",
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "memory_facts",
				name: "idx_memory_facts_recall_vector_gin",
				method: "gin",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					"CREATE INDEX idx_memory_facts_recall_vector_gin ON public.memory_facts USING gin (recall_vector)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "recall_vector",
						opclass: "tsvector_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
		]),
	}),
	"20261129095736_audit-delivery-outbox-poll-order": Object.freeze({
		name: "20261129095736_audit-delivery-outbox-poll-order",
		sha256: "ed335eb6ae3d5363ff8fa9281633868af40cf6305dd5bdc8eed16c461f561a86",
		statements: Object.freeze([
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "audit_delivery_outbox",
				name: "idx_audit_delivery_outbox_timestamp_id",
				method: "btree",
				unique: false,
				concurrently: false,
				expectedIndexDef:
					'CREATE INDEX idx_audit_delivery_outbox_timestamp_id ON public.audit_delivery_outbox USING btree ("timestamp", id)',
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "timestamp",
						opclass: "timestamptz_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
		]),
	}),
	"20261129113000_work_items_delegation_root_index": Object.freeze({
		name: "20261129113000_work_items_delegation_root_index",
		sha256: "6be95db33ff67581ccf898068c133049a765fc64b1437d343f86389f1889268b",
		statements: Object.freeze([
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_items",
				name: "idx_work_items_delegation_root",
				method: "btree",
				unique: false,
				concurrently: false,
				expectedIndexDef:
					"CREATE INDEX idx_work_items_delegation_root ON public.work_items USING btree (org_id, delegation_root_id) WHERE (delegation_root_id IS NOT NULL)",
				expectedExprs: null,
				expectedPred: "(delegation_root_id IS NOT NULL)",
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "org_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "delegation_root_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
		]),
	}),
	"20261129113642_work-items-title-trgm": Object.freeze({
		name: "20261129113642_work-items-title-trgm",
		sha256: "80324e68f2e6de5675798afd8e0bdaf70e11352e2bd0a0d365f8c265a9194164",
		statements: Object.freeze([
			Object.freeze({
				kind: "extension" as const,
				name: "pg_trgm",
				schema: "public",
				version: "1.6",
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_items",
				name: "idx_work_items_title_trgm",
				method: "gin",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					"CREATE INDEX idx_work_items_title_trgm ON public.work_items USING gin (translate(title, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'::text, 'abcdefghijklmnopqrstuvwxyz'::text) gin_trgm_ops)",
				expectedExprs:
					"translate(title, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'::text, 'abcdefghijklmnopqrstuvwxyz'::text)",
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: null,
						opclass: "gin_trgm_ops",
						opclassSchema: "public",
						extension: "pg_trgm",
						extensionVersion: "1.6",
					}),
				]),
			}),
		]),
	}),
	"20261129120002_heavy-query-indexes": Object.freeze({
		name: "20261129120002_heavy-query-indexes",
		sha256: "773076d687c98fe357fac519d6aa1d583d8ebce1f64c0eb03d38a82d504e4cf7",
		statements: Object.freeze([
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "agent_session_requests",
				name: "idx_agent_session_requests_open_unfiled",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					"CREATE INDEX idx_agent_session_requests_open_unfiled ON public.agent_session_requests USING btree (organization_id, user_id, source_at) WHERE ((project_id IS NULL) AND (status <> ALL (ARRAY['done'::text, 'cancelled'::text])))",
				expectedExprs: null,
				expectedPred:
					"((project_id IS NULL) AND (status <> ALL (ARRAY['done'::text, 'cancelled'::text])))",
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "organization_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "user_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 3,
						column: "source_at",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "audit_delivery_outbox",
				name: "idx_audit_delivery_outbox_org_timestamp_id",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					'CREATE INDEX idx_audit_delivery_outbox_org_timestamp_id ON public.audit_delivery_outbox USING btree (organization_id, "timestamp", id)',
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "organization_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "timestamp",
						opclass: "timestamptz_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 3,
						column: "id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "audit_delivery_outbox",
				name: "idx_audit_delivery_outbox_org_actor_timestamp",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					'CREATE INDEX idx_audit_delivery_outbox_org_actor_timestamp ON public.audit_delivery_outbox USING btree (organization_id, actor_id, "timestamp")',
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "organization_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "actor_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 3,
						column: "timestamp",
						opclass: "timestamptz_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "audit_events",
				name: "idx_audit_events_org_actor_timestamp",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					'CREATE INDEX idx_audit_events_org_actor_timestamp ON public.audit_events USING btree (organization_id, actor_id, "timestamp")',
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "organization_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "actor_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 3,
						column: "timestamp",
						opclass: "timestamptz_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "memory_facts",
				name: "idx_memory_facts_org_source_hash",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					"CREATE INDEX idx_memory_facts_org_source_hash ON public.memory_facts USING btree (organization_id, source_hash) WHERE (source_hash IS NOT NULL)",
				expectedExprs: null,
				expectedPred: "(source_hash IS NOT NULL)",
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "organization_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "source_hash",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "tedi_call_costs",
				name: "idx_call_costs_sequence",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					"CREATE INDEX idx_call_costs_sequence ON public.tedi_call_costs USING btree (sequence)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "sequence",
						opclass: "int8_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
		]),
	}),
	"20261129121720_app-tool-csp-domains-tool-index": Object.freeze({
		name: "20261129121720_app-tool-csp-domains-tool-index",
		sha256: "cd98abeedfa127db688717c67950cdb0604816463396c15e69b0bdddef1e5da2",
		statements: Object.freeze([
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "app_tool_csp_domains",
				name: "idx_app_tool_csp_domains_tool",
				method: "btree",
				unique: false,
				concurrently: false,
				expectedIndexDef:
					"CREATE INDEX idx_app_tool_csp_domains_tool ON public.app_tool_csp_domains USING btree (app_tool_id)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "app_tool_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
		]),
	}),
	"20261129152153_hot-read-domain-sequence-indexes": Object.freeze({
		name: "20261129152153_hot-read-domain-sequence-indexes",
		sha256: "01bec39a4b00ac957ca54ff4c9377564ceb10e0677def1ad2886a21e10f34477",
		statements: Object.freeze([
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "memory_facts",
				name: "idx_memory_facts_org_domain_live_created",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					"CREATE INDEX idx_memory_facts_org_domain_live_created ON public.memory_facts USING btree (organization_id, domain_id, created_at) WHERE ((archived_at IS NULL) AND (valid_to IS NULL))",
				expectedExprs: null,
				expectedPred: "((archived_at IS NULL) AND (valid_to IS NULL))",
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "organization_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "domain_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 3,
						column: "created_at",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "tedi_approval_requests",
				name: "idx_approval_requests_sequence",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					"CREATE INDEX idx_approval_requests_sequence ON public.tedi_approval_requests USING btree (sequence)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "sequence",
						opclass: "int8_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_approval_decisions",
				name: "idx_work_approval_decisions_sequence",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					"CREATE INDEX idx_work_approval_decisions_sequence ON public.work_approval_decisions USING btree (sequence)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "sequence",
						opclass: "int8_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_attempt_messages",
				name: "idx_work_attempt_messages_item_sequence",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					"CREATE INDEX idx_work_attempt_messages_item_sequence ON public.work_attempt_messages USING btree (org_id, work_item_id, sequence)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "org_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "work_item_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 3,
						column: "sequence",
						opclass: "int8_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_interaction_responses",
				name: "idx_work_interaction_responses_sequence",
				method: "btree",
				unique: false,
				concurrently: true,
				expectedIndexDef:
					"CREATE INDEX idx_work_interaction_responses_sequence ON public.work_interaction_responses USING btree (sequence)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "sequence",
						opclass: "int8_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
		]),
	}),
	"20261129162021_work_attempt_inspections": Object.freeze({
		name: "20261129162021_work_attempt_inspections",
		sha256: "d36dbd6f6b8222ba35c379b02eec896ffc5ac163313f386c9f1881915aa42557",
		statements: Object.freeze([
			Object.freeze({
				kind: "table" as const,
				schema: "public",
				name: "work_attempt_inspections",
				columns: Object.freeze([
					Object.freeze({
						name: "id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "org_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "work_item_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "attempt_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "executor_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "executor_session_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "external_session_key",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "machine_name",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "repository",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "operation",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "path",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "status",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: "'requested'::text",
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "result_json",
						dataType: "jsonb",
						udtSchema: "pg_catalog",
						udtName: "jsonb",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "client_request_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "created_at",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "claimed_at",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "reported_at",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
					Object.freeze({
						name: "expires_at",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					}),
				]),
				primaryKey: Object.freeze({
					name: "work_attempt_inspections_pkey",
					columns: Object.freeze(["id"]),
				}),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_attempt_inspections",
				name: "uniq_work_attempt_inspection_request",
				method: "btree",
				unique: true,
				concurrently: false,
				expectedIndexDef:
					"CREATE UNIQUE INDEX uniq_work_attempt_inspection_request ON public.work_attempt_inspections USING btree (org_id, work_item_id, client_request_id)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "org_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "work_item_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 3,
						column: "client_request_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_attempt_inspections",
				name: "idx_work_attempt_inspection_attempt_status",
				method: "btree",
				unique: false,
				concurrently: false,
				expectedIndexDef:
					"CREATE INDEX idx_work_attempt_inspection_attempt_status ON public.work_attempt_inspections USING btree (attempt_id, status)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: Object.freeze([
					Object.freeze({
						pos: 1,
						column: "attempt_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
					Object.freeze({
						pos: 2,
						column: "status",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					}),
				]),
			}),
			Object.freeze({
				kind: "foreignKey" as const,
				schema: "public",
				table: "work_attempt_inspections",
				name: "work_attempt_inspections_org_id_organizations_id_fk",
				expectedDef:
					"FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE",
			}),
			Object.freeze({
				kind: "foreignKey" as const,
				schema: "public",
				table: "work_attempt_inspections",
				name: "fk_work_attempt_inspection_item_org",
				expectedDef:
					"FOREIGN KEY (org_id, work_item_id) REFERENCES work_items(org_id, id) ON DELETE CASCADE",
			}),
		]),
	}),
	"20261130115940_work_attempt_outcomes": Object.freeze({
		name: "20261130115940_work_attempt_outcomes",
		sha256: "d6457421ebffa63d28cf942f5b274419e09775f6f79eea8e38751c99a09a797f",
		statements: [
			{
				kind: "table" as const,
				schema: "public",
				name: "deletion_inventory_sources",
				columns: [
					{
						name: "organization_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "owner_kind",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "owner_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "operation_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "version",
						dataType: "bigint",
						udtSchema: "pg_catalog",
						udtName: "int8",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "source",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "status",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "result",
						dataType: "jsonb",
						udtSchema: "pg_catalog",
						udtName: "jsonb",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
				],
				primaryKey: {
					name: "deletion_inventory_sources_pkey",
					columns: [
						"organization_id",
						"owner_kind",
						"owner_id",
						"operation_id",
						"version",
						"source",
					],
				},
			},
			{
				kind: "table" as const,
				schema: "public",
				name: "work_attempt_outcomes",
				columns: [
					{
						name: "id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "org_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "work_item_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "attempt_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "admission_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "attempt_number",
						dataType: "bigint",
						udtSchema: "pg_catalog",
						udtName: "int8",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "work_kind",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "risk_level",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "project_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "size",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "tags",
						dataType: "jsonb",
						udtSchema: "pg_catalog",
						udtName: "jsonb",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "work_item_version",
						dataType: "bigint",
						udtSchema: "pg_catalog",
						udtName: "int8",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "executor_type",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "executor_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "tool",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "model",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "effort",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "decider",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "tokens_in",
						dataType: "bigint",
						udtSchema: "pg_catalog",
						udtName: "int8",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "tokens_out",
						dataType: "bigint",
						udtSchema: "pg_catalog",
						udtName: "int8",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "cost_micros",
						dataType: "bigint",
						udtSchema: "pg_catalog",
						udtName: "int8",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "estimated_cost_usd",
						dataType: "double precision",
						udtSchema: "pg_catalog",
						udtName: "float8",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "started_at",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "finished_at",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "wall_time_ms",
						dataType: "bigint",
						udtSchema: "pg_catalog",
						udtName: "int8",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "outcome",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "reworked_at",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "metadata",
						dataType: "jsonb",
						udtSchema: "pg_catalog",
						udtName: "jsonb",
						nullable: false,
						columnDefault: "'{}'::jsonb",
						identity: "",
						generated: "",
					},
				],
				primaryKey: {
					name: "work_attempt_outcomes_pkey",
					columns: ["id"],
				},
			},
			{
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_attempt_outcomes",
				name: "uniq_work_attempt_outcome_attempt",
				method: "btree",
				unique: true,
				concurrently: false,
				expectedIndexDef:
					"CREATE UNIQUE INDEX uniq_work_attempt_outcome_attempt ON public.work_attempt_outcomes USING btree (attempt_id)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: [
					{
						pos: 1,
						attnum: 4,
						column: "attempt_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
				],
			},
			{
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_attempt_outcomes",
				name: "idx_work_attempt_outcome_org_grouping",
				method: "btree",
				unique: false,
				concurrently: false,
				expectedIndexDef:
					"CREATE INDEX idx_work_attempt_outcome_org_grouping ON public.work_attempt_outcomes USING btree (org_id, work_kind, tool, model, effort)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: [
					{
						pos: 1,
						attnum: 2,
						column: "org_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
					{
						pos: 2,
						attnum: 7,
						column: "work_kind",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
					{
						pos: 3,
						attnum: 15,
						column: "tool",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
					{
						pos: 4,
						attnum: 16,
						column: "model",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
					{
						pos: 5,
						attnum: 17,
						column: "effort",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
				],
			},
			{
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_attempt_outcomes",
				name: "idx_work_attempt_outcome_org_finished",
				method: "btree",
				unique: false,
				concurrently: false,
				expectedIndexDef:
					"CREATE INDEX idx_work_attempt_outcome_org_finished ON public.work_attempt_outcomes USING btree (org_id, finished_at)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: [
					{
						pos: 1,
						attnum: 2,
						column: "org_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
					{
						pos: 2,
						attnum: 24,
						column: "finished_at",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
				],
			},
			{
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "work_attempt_outcomes",
				name: "idx_work_attempt_outcome_work_item",
				method: "btree",
				unique: false,
				concurrently: false,
				expectedIndexDef:
					"CREATE INDEX idx_work_attempt_outcome_work_item ON public.work_attempt_outcomes USING btree (org_id, work_item_id)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: [
					{
						pos: 1,
						attnum: 2,
						column: "org_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
					{
						pos: 2,
						attnum: 3,
						column: "work_item_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
				],
			},
			{
				kind: "foreignKey" as const,
				schema: "public",
				table: "work_attempt_outcomes",
				name: "work_attempt_outcomes_org_id_organizations_id_fk",
				expectedDef:
					"FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE",
			},
			{
				kind: "foreignKey" as const,
				schema: "public",
				table: "work_attempt_outcomes",
				name: "work_attempt_outcomes_attempt_id_work_attempts_id_fk",
				expectedDef:
					"FOREIGN KEY (attempt_id) REFERENCES work_attempts(id) ON DELETE CASCADE",
			},
			{
				kind: "foreignKey" as const,
				schema: "public",
				table: "work_attempt_outcomes",
				name: "fk_work_attempt_outcome_item_org",
				expectedDef:
					"FOREIGN KEY (org_id, work_item_id) REFERENCES work_items(org_id, id) ON DELETE CASCADE",
			},
		],
	}),
	"20261130122302_runner_policy": Object.freeze({
		name: "20261130122302_runner_policy",
		sha256: "8d0eb6e1b707d8fba6a156bb574705a4eb7bf8708c56739014abe01b04ecbc22",
		statements: [
			{
				kind: "table" as const,
				schema: "public",
				name: "runner_policy_revisions",
				columns: [
					{
						name: "organization_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "revision",
						dataType: "integer",
						udtSchema: "pg_catalog",
						udtName: "int4",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "policy",
						dataType: "jsonb",
						udtSchema: "pg_catalog",
						udtName: "jsonb",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "updated_at",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "updated_by",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
				],
				primaryKey: {
					name: "runner_policy_revisions_pkey",
					columns: ["organization_id", "revision"],
				},
			},
			{
				kind: "foreignKey" as const,
				schema: "public",
				table: "runner_policy_revisions",
				name: "runner_policy_revisions_organization_id_organizations_id_fkey",
				expectedDef:
					"FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE",
			},
		],
	}),
	"20261130172210_work_review_policy": Object.freeze({
		name: "20261130172210_work_review_policy",
		sha256: "1c294dc55474480f2227348fada7f76dac623bcbc39f1e9b1eeba08821b120a3",
		statements: Object.freeze([
			Object.freeze({
				kind: "addColumn" as const,
				schema: "public",
				table: "work_items",
				name: "review_policy",
				column: Object.freeze({
					dataType: "text" as const,
					nullable: false,
					columnDefault: "'check'::text",
				}),
			}),
			Object.freeze({
				kind: "addColumn" as const,
				schema: "public",
				table: "work_items",
				name: "handed_in_at",
				column: Object.freeze({
					dataType: "text" as const,
					nullable: true,
					columnDefault: null,
				}),
			}),
			Object.freeze({
				kind: "addColumn" as const,
				schema: "public",
				table: "work_items",
				name: "handed_in_attempt_id",
				column: Object.freeze({
					dataType: "text" as const,
					nullable: true,
					columnDefault: null,
				}),
			}),
			Object.freeze({
				kind: "addColumn" as const,
				schema: "public",
				table: "work_items",
				name: "review_due_at",
				column: Object.freeze({
					dataType: "text" as const,
					nullable: true,
					columnDefault: null,
				}),
			}),
			Object.freeze({
				kind: "addColumn" as const,
				schema: "public",
				table: "work_items",
				name: "review_work_item_id",
				column: Object.freeze({
					dataType: "text" as const,
					nullable: true,
					columnDefault: null,
				}),
			}),
			Object.freeze({
				kind: "addColumn" as const,
				schema: "public",
				table: "work_items",
				name: "review_of_work_item_id",
				column: Object.freeze({
					dataType: "text" as const,
					nullable: true,
					columnDefault: null,
				}),
			}),
			Object.freeze({
				kind: "addColumn" as const,
				schema: "public",
				table: "work_items",
				name: "review_round",
				column: Object.freeze({
					dataType: "bigint" as const,
					nullable: false,
					columnDefault: "0",
				}),
			}),
		]),
	}),
	"20261130200001_docs-github-connection": Object.freeze({
		name: "20261130200001_docs-github-connection",
		sha256: "0f06be2e0eb1c7ce9f8af29afa11ff12a6846575827768efdd67bc5c750de195",
		statements: Object.freeze([
			Object.freeze({
				kind: "addColumn" as const,
				schema: "public",
				table: "docs_sites",
				name: "github_connection",
				column: Object.freeze({
					dataType: "text" as const,
					nullable: true,
					columnDefault: null,
				}),
			}),
		]),
	}),
	"20261130133446_routing_mode": Object.freeze({
		name: "20261130133446_routing_mode",
		sha256: "381cfa208831b5b14c359a314f894cce43c70c0e97efe2541dcaddd955721bfb",
		statements: [
			{
				kind: "table" as const,
				schema: "public",
				name: "routing_decisions",
				columns: [
					{
						name: "id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "organization_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "work_item_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "work_title",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "mode",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "mode_source",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "status",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "executor",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "likelihood",
						dataType: "double precision",
						udtSchema: "pg_catalog",
						udtName: "float8",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "offered",
						dataType: "jsonb",
						udtSchema: "pg_catalog",
						udtName: "jsonb",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "model",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "latency_ms",
						dataType: "bigint",
						udtSchema: "pg_catalog",
						udtName: "int8",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "reason",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "created_at",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
				],
				primaryKey: {
					name: "routing_decisions_pkey",
					columns: ["id"],
				},
			},
			{
				kind: "table" as const,
				schema: "public",
				name: "routing_mode_settings",
				columns: [
					{
						name: "organization_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "scope",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "scope_id",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "mode",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "economy_success_floor",
						dataType: "double precision",
						udtSchema: "pg_catalog",
						udtName: "float8",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "label",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "updated_by",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: true,
						columnDefault: null,
						identity: "",
						generated: "",
					},
					{
						name: "updated_at",
						dataType: "text",
						udtSchema: "pg_catalog",
						udtName: "text",
						nullable: false,
						columnDefault:
							"to_char((CURRENT_TIMESTAMP AT TIME ZONE 'UTC'::text), 'YYYY-MM-DD HH24:MI:SS'::text)",
						identity: "",
						generated: "",
					},
				],
				primaryKey: {
					name: "routing_mode_settings_pkey",
					columns: ["organization_id", "scope", "scope_id"],
				},
			},
			{
				kind: "index" as const,
				schema: "public",
				tableSchema: "public",
				table: "routing_decisions",
				name: "routing_decisions_org_created_idx",
				method: "btree",
				unique: false,
				concurrently: false,
				expectedIndexDef:
					"CREATE INDEX routing_decisions_org_created_idx ON public.routing_decisions USING btree (organization_id, created_at)",
				expectedExprs: null,
				expectedPred: null,
				expectedKeys: [
					{
						pos: 1,
						attnum: 2,
						column: "organization_id",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
					{
						pos: 2,
						attnum: 14,
						column: "created_at",
						opclass: "text_ops",
						opclassSchema: "pg_catalog",
						extension: null,
						extensionVersion: null,
					},
				],
			},
			{
				kind: "foreignKey" as const,
				schema: "public",
				table: "routing_decisions",
				name: "fk_routing_decisions_organization_id_organizations_id_fk",
				expectedDef:
					"FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE",
			},
			{
				kind: "foreignKey" as const,
				schema: "public",
				table: "routing_mode_settings",
				name: "fk_routing_mode_settings_organization_id_organizations_id_fk",
				expectedDef:
					"FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE",
			},
		],
	}),
});

export function migrationSha256(sql: string): string {
	return createHash("sha256").update(sql).digest("hex");
}

export interface ParsedIndexHead {
	unique: boolean;
	concurrently: boolean;
	name: string;
	schema: string;
	table: string;
	method: string;
}

export type ClassifiedStatement =
	| { kind: "index"; index: ParsedIndexHead }
	| { kind: "extension"; name: string }
	| { kind: "table"; schema: string; name: string }
	| { kind: "foreignKey"; schema: string; table: string; name: string }
	| ReviewedAlterTarget
	| { kind: "other" };

const IDENT = `[a-z_][a-z0-9_]*`;

export function splitStatements(sql: string): string[] {
	return sql
		.split(/-->\s*statement-breakpoint/)
		.map((part) =>
			part
				.split("\n")
				.filter((line) => !line.trimStart().startsWith("--"))
				.join("\n")
				.trim(),
		)
		.filter((part) => part.length > 0);
}

function parseCreateIndexHead(statement: string): ParsedIndexHead {
	const trimmed = statement.trim();
	const head = new RegExp(
		`^create\\s+(unique\\s+)?index\\s+(concurrently\\s+)?` +
			`(if\\s+not\\s+exists\\s+)?` +
			`(?:"(${IDENT})"|(${IDENT}))\\s+on\\s+` +
			`(?:"(${IDENT})"|(${IDENT}))?(?:\\s*\\.\\s*)?(?:"(${IDENT})"|(${IDENT}))` +
			`(?:\\s+using\\s+(${IDENT}))?`,
		"i",
	).exec(trimmed);
	if (!head)
		throw new RolloutError(`Cannot parse CREATE INDEX: ${statement}`, 400);
	const name = head[4] ?? head[5];
	const first = head[6] ?? head[7];
	const second = head[8] ?? head[9];
	const schema = first ?? "public";
	const table = second;
	if (!name || !table)
		throw new RolloutError(`Cannot parse CREATE INDEX: ${statement}`, 400);
	// Guard against multi-statement smuggling after a semicolon.
	const withoutTrailingSemi = trimmed.replace(/;+\s*$/, "");
	if (withoutTrailingSemi.includes(";"))
		throw new RolloutError(
			`CREATE INDEX chunk contains multiple statements: ${statement}`,
			400,
		);
	return {
		unique: Boolean(head[1]),
		concurrently: Boolean(head[2]),
		name,
		schema,
		table,
		method: (head[10] ?? "btree").toLowerCase(),
	};
}

const QUALIFIED_NAME = `(?:(?:"(${IDENT})"|(${IDENT}))\\s*\\.\\s*)?(?:"(${IDENT})"|(${IDENT}))`;

/**
 * Index just past the parenthesis that closes the one at `open`, skipping
 * single-quoted literals and double-quoted identifiers; -1 when unbalanced.
 */
function matchingParenEnd(text: string, open: number): number {
	let depth = 0;
	for (let i = open; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === "'" || ch === '"') {
			const close = text.indexOf(ch, i + 1);
			if (close === -1) return -1;
			i = close;
			continue;
		}
		if (ch === "(") depth += 1;
		else if (ch === ")") {
			depth -= 1;
			if (depth === 0) return i + 1;
		}
	}
	return -1;
}

/**
 * Plain `CREATE TABLE [schema.]name (...)` whose column list is the whole
 * statement: no IF NOT EXISTS, TEMP/UNLOGGED, AS SELECT, PARTITION OF,
 * INHERITS, WITH or TABLESPACE clauses, and no second statement.
 */
function classifyCreateTable(trimmed: string): ClassifiedStatement {
	const head = new RegExp(
		`^create\\s+table\\s+${QUALIFIED_NAME}\\s*\\(`,
		"i",
	).exec(trimmed);
	if (!head) return { kind: "other" };
	const name = head[3] ?? head[4];
	if (!name) return { kind: "other" };
	const end = matchingParenEnd(trimmed, head[0].length - 1);
	if (end === -1 || !/^\s*;?\s*$/.test(trimmed.slice(end)))
		return { kind: "other" };
	if (trimmed.slice(0, end).includes(";")) return { kind: "other" };
	return { kind: "table", schema: head[1] ?? head[2] ?? "public", name };
}

/**
 * `ALTER TABLE [ONLY] [schema.]table ADD CONSTRAINT name FOREIGN KEY (...)
 * REFERENCES ...` as one statement, never NOT VALID. Every other ALTER form
 * classifies as "other".
 */
function classifyAddForeignKey(trimmed: string): ClassifiedStatement {
	const head = new RegExp(
		`^alter\\s+table\\s+(?:only\\s+)?${QUALIFIED_NAME}\\s+add\\s+constraint\\s+` +
			`(?:"(${IDENT})"|(${IDENT}))\\s+foreign\\s+key\\s*\\([^;]*\\)\\s*references\\s`,
		"i",
	).exec(trimmed);
	if (!head) return { kind: "other" };
	const table = head[3] ?? head[4];
	const name = head[5] ?? head[6];
	if (!table || !name) return { kind: "other" };
	const withoutTrailingSemi = trimmed.replace(/;+\s*$/, "");
	if (withoutTrailingSemi.includes(";")) return { kind: "other" };
	if (/\snot\s+valid\b/i.test(withoutTrailingSemi)) return { kind: "other" };
	return {
		kind: "foreignKey",
		schema: head[1] ?? head[2] ?? "public",
		table,
		name,
	};
}

export function classifyStatement(statement: string): ClassifiedStatement {
	const trimmed = statement.trim();
	// Admit only these narrow, schema-qualified forms. The digest also pins the
	// complete function body, whose dollar quotes can contain semicolons.
	const column =
		/^alter\s+table\s+"([a-z_][a-z0-9_]*)"\."([a-z_][a-z0-9_]*)"\s+add\s+column\s+"([a-z_][a-z0-9_]*)"\s+tsvector\s*;?$/i.exec(
			trimmed,
		);
	if (column)
		return {
			kind: "addColumn",
			schema: column[1]!,
			table: column[2]!,
			name: column[3]!,
		};
	const plain =
		/^alter\s+table\s+"([a-z_][a-z0-9_]*)"\s+add\s+column\s+"([a-z_][a-z0-9_]*)"\s+(text|bigint)(?:\s+default\s+('[a-z0-9_]*'|-?\d+))?(\s+not\s+null)?\s*;?$/i.exec(
			trimmed,
		);
	if (plain) {
		const dataType = plain[3]!.toLowerCase() as ReviewedPlainColumn["dataType"];
		const literal = plain[4];
		if (
			literal !== undefined &&
			literal.startsWith("'") !== (dataType === "text")
		)
			return { kind: "other" };
		return {
			kind: "addColumn",
			schema: "public",
			table: plain[1]!,
			name: plain[2]!,
			column: {
				dataType,
				nullable: plain[5] === undefined,
				columnDefault:
					literal === undefined
						? null
						: dataType === "text"
							? `${literal}::text`
							: literal,
			},
		};
	}
	const fn =
		/^create\s+function\s+"([a-z_][a-z0-9_]*)"\."([a-z_][a-z0-9_]*)"\(\)\s+returns\s+trigger\s+language\s+plpgsql\s+set\s+search_path\s*=\s*pg_catalog\s+as\s+\$function\$(?:(?!\$function\$)[\s\S])*\$function\$\s*;?$/i.exec(
			trimmed,
		);
	if (fn) return { kind: "function", schema: fn[1]!, name: fn[2]! };
	const trigger =
		/^create\s+trigger\s+"([a-z_][a-z0-9_]*)"\s+before\s+insert\s+or\s+update\s+on\s+"([a-z_][a-z0-9_]*)"\."([a-z_][a-z0-9_]*)"\s+for\s+each\s+row\s+execute\s+function\s+"\2"\."([a-z_][a-z0-9_]*)"\(\)\s*;?$/i.exec(
			trimmed,
		);
	if (trigger)
		return {
			kind: "trigger",
			name: trigger[1]!,
			schema: trigger[2]!,
			table: trigger[3]!,
			functionName: trigger[4]!,
		};
	if (/^create\s+(unique\s+)?index\s/i.test(trimmed))
		return { kind: "index", index: parseCreateIndexHead(trimmed) };
	if (/^create\s+table\s/i.test(trimmed)) return classifyCreateTable(trimmed);
	if (/^alter\s+table\s/i.test(trimmed)) return classifyAddForeignKey(trimmed);
	const extension =
		/^create\s+extension\s+(if\s+not\s+exists\s+)?(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*))\s*;?\s*$/i.exec(
			trimmed,
		);
	if (extension) {
		const name = extension[2] ?? extension[3];
		if (name) return { kind: "extension", name };
	}
	return { kind: "other" };
}

function isReviewedAlter(
	value: ClassifiedStatement | ReviewedStatementExpectation,
): value is ReviewedAlterTarget {
	return (
		value.kind === "addColumn" ||
		value.kind === "function" ||
		value.kind === "trigger"
	);
}

async function reviewedAlterState(
	query: PgQuery,
	expected: ReviewedAlterExpectation,
): Promise<{ matches: boolean; def: string } | undefined> {
	const { kind, schema, table, name, functionName } = expected;
	if (kind === "function") {
		const { rows } = await query(
			`SELECT CASE WHEN p.prokind = 'f' THEN pg_get_functiondef(p.oid) END AS def
			FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
			WHERE n.nspname = $1 AND p.proname = $2 AND p.pronargs = 0`,
			[schema, name],
		);
		const row = rows[0];
		return (
			row && { matches: row.def === expected.expectedDef, def: String(row.def) }
		);
	}
	if (kind === "addColumn") {
		const { rows } = await query(
			`SELECT format_type(a.atttypid, a.atttypmod) AS def,
				a.attname IS NOT NULL AS present,
				c.relkind = 'r' AND c.relpersistence = 'p' AND NOT EXISTS (
					SELECT 1 FROM pg_inherits i WHERE i.inhparent = c.oid OR i.inhrelid = c.oid
				) AS target_ok,
				a.atttypid = 'pg_catalog.tsvector'::regtype AND a.atttypmod = -1
				AND NOT a.attnotnull AND NOT a.atthasdef AND NOT a.atthasmissing
				AND a.attidentity = '' AND a.attgenerated = '' AS matches,
				NOT a.attnotnull AS nullable,
				pg_get_expr(d.adbin, d.adrelid) AS column_default,
				a.attidentity = '' AND a.attgenerated = '' AS plain
			FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = $3
				AND a.attnum > 0 AND NOT a.attisdropped
			LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
			WHERE n.nspname = $1 AND c.relname = $2`,
			[schema, table, name],
		);
		const row = rows[0];
		if (row?.target_ok !== true)
			throw new RolloutError(
				`Reviewed column target ${schema}.${table} must be an existing permanent table without inheritance`,
				409,
			);
		if (row.present !== true) return undefined;
		const column = expected.column;
		const matches = column
			? row.plain === true &&
				row.def === column.dataType &&
				row.nullable === column.nullable &&
				(row.column_default ?? null) === column.columnDefault
			: row.matches === true;
		return { matches, def: String(row.def) };
	}
	// pg_trigger's row (1), before (2), insert (4), and update (16) bits.
	const { rows } = await query(
		`SELECT pg_get_triggerdef(t.oid) AS def,
			t.tgtype = 23 AND t.tgenabled = 'O' AND NOT t.tgisinternal
			AND t.tgconstraint = 0 AND t.tgparentid = 0 AND t.tgnargs = 0
			AND t.tgattr::text = '' AND t.tgqual IS NULL
			AND t.tgnewtable IS NULL AND t.tgoldtable IS NULL
			AND pn.nspname = $1 AND p.proname = $4 AND p.pronargs = 0 AS matches
		FROM pg_trigger t
		JOIN pg_class c ON c.oid = t.tgrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_proc p ON p.oid = t.tgfoid
		JOIN pg_namespace pn ON pn.oid = p.pronamespace
		WHERE n.nspname = $1 AND c.relname = $2 AND t.tgname = $3`,
		[schema, table, name, functionName],
	);
	const row = rows[0];
	return row && { matches: row.matches === true, def: String(row.def) };
}

async function applyReviewedAlter(
	query: PgQuery,
	expected: ReviewedAlterExpectation,
	runDdl?: () => Promise<number>,
): Promise<StatementReceipt> {
	const existing = await reviewedAlterState(query, expected);
	const retries = !existing && runDdl ? await runDdl() : 0;
	const state =
		existing ?? (runDdl && (await reviewedAlterState(query, expected)));
	const target = [expected.schema, expected.table, expected.name]
		.filter(Boolean)
		.join(".");
	if (!state)
		throw new RolloutError(
			`Reviewed ${expected.kind} ${target} is absent`,
			409,
		);
	if (!state.matches)
		throw new RolloutError(
			`${expected.kind} ${target} differs from the reviewed definition`,
			409,
		);
	return {
		kind: expected.kind,
		name: expected.name,
		schema: expected.schema,
		table: expected.table,
		def: state.def,
		outcome: runDdl ? (existing ? "preserved" : "created") : "verified",
		retries,
	};
}

export interface ExtensionState {
	name: string;
	schema: string;
	version: string;
}

async function extensionState(
	query: PgQuery,
	name: string,
): Promise<ExtensionState | undefined> {
	const result = await query(
		`SELECT e.extname AS name,
			n.nspname AS schema,
			e.extversion AS version
		FROM pg_extension e
		JOIN pg_namespace n ON n.oid = e.extnamespace
		WHERE e.extname = $1`,
		[name],
	);
	const row = result.rows[0];
	if (!row) return undefined;
	return {
		name: String(row.name),
		schema: String(row.schema),
		version: String(row.version),
	};
}

function assertExtensionMatches(
	expected: ReviewedExtensionExpectation,
	actual: ExtensionState,
): void {
	if (
		actual.name !== expected.name ||
		actual.schema !== expected.schema ||
		actual.version !== expected.version
	) {
		throw new RolloutError(
			`Extension ${expected.name} does not match approved identity/version ` +
				`(actual: ${actual.name}@${actual.version} in schema ${actual.schema}; ` +
				`expected: ${expected.name}@${expected.version} in schema ${expected.schema})`,
			409,
		);
	}
}

export interface IndexKeyState {
	pos: number;
	attnum: number;
	column: string | null;
	opclass: string | null;
	opclassSchema: string | null;
	extension: string | null;
	extensionVersion: string | null;
}

export interface IndexState {
	schema: string;
	name: string;
	tableSchema: string;
	table: string;
	method: string;
	unique: boolean;
	ready: boolean;
	valid: boolean;
	live: boolean;
	def: string;
	exprs: string | null;
	pred: string | null;
	keys: IndexKeyState[];
}

export async function indexState(
	query: PgQuery,
	name: string,
	schema: string,
): Promise<IndexState | undefined> {
	const result = await query(
		`SELECT n.nspname AS schema,
			c.relname AS name,
			tn.nspname AS table_schema,
			t.relname AS table_name,
			am.amname AS method,
			i.indisunique AS is_unique,
			i.indisready AS ready,
			i.indisvalid AS valid,
			i.indislive AS live,
			pg_get_indexdef(i.indexrelid) AS def,
			pg_get_expr(i.indexprs, i.indrelid) AS exprs,
			pg_get_expr(i.indpred, i.indrelid) AS pred,
			(
				SELECT json_agg(
					json_build_object(
						'pos', k.ord,
						'attnum', k.attnum,
						'column', a.attname,
						'opclass', opc.opcname,
						'opclassSchema', opcn.nspname,
						'extension', ext.extname,
						'extensionVersion', ext.extversion
					) ORDER BY k.ord
				)
				FROM unnest(i.indkey::int2[], i.indclass::oid[]) WITH ORDINALITY AS k(attnum, opcoid, ord)
				LEFT JOIN pg_attribute a
					ON a.attrelid = i.indrelid AND a.attnum = k.attnum AND k.attnum > 0
				LEFT JOIN pg_opclass opc ON opc.oid = k.opcoid
				LEFT JOIN pg_namespace opcn ON opcn.oid = opc.opcnamespace
				LEFT JOIN pg_depend dep
					ON dep.classid = 'pg_opclass'::regclass
					AND dep.objid = opc.oid
					AND dep.deptype = 'e'
				LEFT JOIN pg_extension ext ON ext.oid = dep.refobjid
			) AS keys
		FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_class t ON t.oid = i.indrelid
		JOIN pg_namespace tn ON tn.oid = t.relnamespace
		JOIN pg_am am ON am.oid = c.relam
		WHERE c.relname = $1 AND n.nspname = $2`,
		[name, schema],
	);
	const row = result.rows[0];
	if (!row) return undefined;
	const rawKeys =
		typeof row.keys === "string" ? (JSON.parse(row.keys) as unknown) : row.keys;
	const keys: IndexKeyState[] = Array.isArray(rawKeys)
		? rawKeys.map((entry) => {
				const k = entry as Record<string, unknown>;
				return {
					pos: Number(k.pos),
					attnum: Number(k.attnum),
					column:
						k.column === null || k.column === undefined
							? null
							: String(k.column),
					opclass:
						k.opclass === null || k.opclass === undefined
							? null
							: String(k.opclass),
					opclassSchema:
						k.opclassSchema === null || k.opclassSchema === undefined
							? null
							: String(k.opclassSchema),
					extension:
						k.extension === null || k.extension === undefined
							? null
							: String(k.extension),
					extensionVersion:
						k.extensionVersion === null || k.extensionVersion === undefined
							? null
							: String(k.extensionVersion),
				};
			})
		: [];
	return {
		schema: String(row.schema),
		name: String(row.name),
		tableSchema: String(row.table_schema),
		table: String(row.table_name),
		method: String(row.method),
		unique: row.is_unique === true,
		ready: row.ready === true,
		valid: row.valid === true,
		live: row.live === true,
		def: String(row.def),
		exprs:
			row.exprs === null || row.exprs === undefined ? null : String(row.exprs),
		pred: row.pred === null || row.pred === undefined ? null : String(row.pred),
		keys,
	};
}

async function assertNoActiveBuild(
	query: PgQuery,
	name: string,
	schema: string,
): Promise<void> {
	const result = await query(
		`SELECT c.relname AS index_name, n.nspname AS schema, p.phase
		FROM pg_stat_progress_create_index p
		JOIN pg_class c ON c.oid = p.index_relid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relname = $1 AND n.nspname = $2`,
		[name, schema],
	);
	const build = result.rows[0];
	if (build)
		throw new RolloutError(
			`A CREATE INDEX build for ${schema}.${name} is already in progress ` +
				`(phase ${String(build.phase)}); inspect its progress instead of retrying`,
			409,
		);
}

/**
 * Exact, case-sensitive catalog verification for a reviewed index operation.
 * Does not strip casts or parentheses or fold SQL literal case.
 */
export function assertIndexMatches(
	expected: ReviewedIndexExpectation,
	state: IndexState,
): void {
	if (!state.ready || !state.valid || !state.live)
		throw new RolloutError(
			`Index ${state.schema}.${state.name} exists but is not usable ` +
				`(indisready=${state.ready}, indisvalid=${state.valid}, indislive=${state.live}); ` +
				`it is left in place for the owner to inspect or rebuild`,
			409,
		);
	if (
		state.schema !== expected.schema ||
		state.tableSchema !== expected.tableSchema ||
		state.table !== expected.table ||
		state.method !== expected.method ||
		state.unique !== expected.unique
	) {
		throw new RolloutError(
			`Index ${state.schema}.${state.name} has unexpected relation/method metadata ` +
				`(actual: ${state.tableSchema}.${state.table} USING ${state.method} unique=${state.unique}; ` +
				`expected: ${expected.tableSchema}.${expected.table} USING ${expected.method} unique=${expected.unique}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
	}
	if (state.def !== expected.expectedIndexDef) {
		throw new RolloutError(
			`Index ${state.schema}.${state.name} exists with a different definition ` +
				`(actual: ${state.def}; expected: ${expected.expectedIndexDef}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
	}
	if (state.exprs !== expected.expectedExprs) {
		throw new RolloutError(
			`Index ${state.schema}.${state.name} has a different expression ` +
				`(actual: ${String(state.exprs)}; expected: ${String(expected.expectedExprs)}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
	}
	if (state.pred !== expected.expectedPred) {
		throw new RolloutError(
			`Index ${state.schema}.${state.name} has a different predicate ` +
				`(actual: ${String(state.pred)}; expected: ${String(expected.expectedPred)}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
	}
	if (state.keys.length !== expected.expectedKeys.length) {
		throw new RolloutError(
			`Index ${state.schema}.${state.name} has ${state.keys.length} key(s), ` +
				`expected ${expected.expectedKeys.length}; it is left in place for the owner to resolve`,
			409,
		);
	}
	for (let i = 0; i < expected.expectedKeys.length; i += 1) {
		const exp = expected.expectedKeys[i]!;
		const act = state.keys[i]!;
		if (
			act.pos !== exp.pos ||
			act.column !== exp.column ||
			act.opclass !== exp.opclass ||
			act.opclassSchema !== exp.opclassSchema ||
			act.extension !== exp.extension ||
			act.extensionVersion !== exp.extensionVersion
		) {
			throw new RolloutError(
				`Index ${state.schema}.${state.name} key #${exp.pos} opclass/ownership mismatch ` +
					`(actual: column=${String(act.column)} opclass=${String(act.opclassSchema)}.${String(act.opclass)} ext=${String(act.extension)}@${String(act.extensionVersion)}; ` +
					`expected: column=${String(exp.column)} opclass=${exp.opclassSchema}.${exp.opclass} ext=${String(exp.extension)}@${String(exp.extensionVersion)}); ` +
					`it is left in place for the owner to resolve`,
				409,
			);
		}
	}
}

export type TableColumnState = ReviewedTableColumnExpectation;

export interface TableConstraintState {
	name: string;
	type: string;
}

export interface TableState {
	schema: string;
	name: string;
	relkind: string;
	persistence: string;
	columns: TableColumnState[];
	primaryKey: { name: string; columns: string[] } | null;
	/** Every constraint except NOT NULL rows (PostgreSQL 18 stores those in pg_constraint too). */
	constraints: TableConstraintState[];
}

function parseJsonColumn(value: unknown): unknown {
	return typeof value === "string" ? (JSON.parse(value) as unknown) : value;
}

/** Live catalog state of a table; reviewed table expectations are generated from this read. */
export async function tableState(
	query: PgQuery,
	name: string,
	schema: string,
): Promise<TableState | undefined> {
	const result = await query(
		`SELECT n.nspname AS schema,
			c.relname AS name,
			c.relkind::text AS relkind,
			c.relpersistence::text AS persistence,
			(
				SELECT json_agg(
					json_build_object(
						'name', a.attname,
						'dataType', format_type(a.atttypid, a.atttypmod),
						'udtSchema', tn.nspname,
						'udtName', t.typname,
						'nullable', NOT a.attnotnull,
						'columnDefault', pg_get_expr(d.adbin, d.adrelid),
						'identity', a.attidentity::text,
						'generated', a.attgenerated::text
					) ORDER BY a.attnum
				)
				FROM pg_attribute a
				JOIN pg_type t ON t.oid = a.atttypid
				JOIN pg_namespace tn ON tn.oid = t.typnamespace
				LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
				WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
			) AS columns,
			(
				SELECT json_build_object(
					'name', pk.conname,
					'columns', (
						SELECT json_agg(a.attname ORDER BY k.ord)
						FROM unnest(pk.conkey) WITH ORDINALITY AS k(attnum, ord)
						JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
					)
				)
				FROM pg_constraint pk
				WHERE pk.conrelid = c.oid AND pk.contype = 'p'
			) AS primary_key,
			(
				SELECT json_agg(
					json_build_object('name', con.conname, 'type', con.contype::text)
					ORDER BY con.conname
				)
				FROM pg_constraint con
				WHERE con.conrelid = c.oid AND con.contype <> 'n'
			) AS constraints
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relname = $1 AND n.nspname = $2`,
		[name, schema],
	);
	const row = result.rows[0];
	if (!row) return undefined;
	const rawColumns = parseJsonColumn(row.columns);
	const rawPk = parseJsonColumn(row.primary_key) as {
		name: unknown;
		columns: unknown;
	} | null;
	const rawConstraints = parseJsonColumn(row.constraints);
	return {
		schema: String(row.schema),
		name: String(row.name),
		relkind: String(row.relkind),
		persistence: String(row.persistence),
		columns: Array.isArray(rawColumns)
			? rawColumns.map((entry) => {
					const col = entry as Record<string, unknown>;
					return {
						name: String(col.name),
						dataType: String(col.dataType),
						udtSchema: String(col.udtSchema),
						udtName: String(col.udtName),
						nullable: col.nullable === true,
						columnDefault:
							col.columnDefault === null || col.columnDefault === undefined
								? null
								: String(col.columnDefault),
						identity: String(col.identity ?? ""),
						generated: String(col.generated ?? ""),
					};
				})
			: [],
		primaryKey: rawPk
			? {
					name: String(rawPk.name),
					columns: Array.isArray(rawPk.columns)
						? rawPk.columns.map((column) => String(column))
						: [],
				}
			: null,
		constraints: Array.isArray(rawConstraints)
			? rawConstraints.map((entry) => {
					const con = entry as Record<string, unknown>;
					return { name: String(con.name), type: String(con.type) };
				})
			: [],
	};
}

/**
 * Exact catalog verification for a reviewed CREATE TABLE: ordinary permanent
 * table, exactly the reviewed columns in order (type, nullability, default,
 * identity, generation), the reviewed primary key, and no constraint other
 * than that key and the foreign keys the same reviewed migration adds.
 */
export function assertTableMatches(
	expected: ReviewedTableExpectation,
	state: TableState,
	allowedForeignKeys: ReadonlySet<string>,
): void {
	const where = `Table ${state.schema}.${state.name}`;
	const keep = "it is left in place for the owner to resolve";
	if (state.relkind !== "r" || state.persistence !== "p")
		throw new RolloutError(
			`${where} exists but is not an ordinary permanent table ` +
				`(relkind=${state.relkind}, relpersistence=${state.persistence}); ${keep}`,
			409,
		);
	const actualColumns = JSON.stringify(state.columns);
	const expectedColumns = JSON.stringify(
		expected.columns.map((col) => ({
			name: col.name,
			dataType: col.dataType,
			udtSchema: col.udtSchema,
			udtName: col.udtName,
			nullable: col.nullable,
			columnDefault: col.columnDefault,
			identity: col.identity,
			generated: col.generated,
		})),
	);
	if (actualColumns !== expectedColumns)
		throw new RolloutError(
			`${where} exists with different columns ` +
				`(actual: ${actualColumns}; expected: ${expectedColumns}); ${keep}`,
			409,
		);
	const actualPk = JSON.stringify(state.primaryKey);
	const expectedPk = JSON.stringify({
		name: expected.primaryKey.name,
		columns: [...expected.primaryKey.columns],
	});
	if (actualPk !== expectedPk)
		throw new RolloutError(
			`${where} has a different primary key ` +
				`(actual: ${actualPk}; expected: ${expectedPk}); ${keep}`,
			409,
		);
	const unexpected = state.constraints.filter(
		(con) =>
			!(con.type === "p" && con.name === expected.primaryKey.name) &&
			!(con.type === "f" && allowedForeignKeys.has(con.name)),
	);
	if (unexpected.length > 0)
		throw new RolloutError(
			`${where} has unreviewed constraint(s) ` +
				`${unexpected.map((con) => `${con.name} (${con.type})`).join(", ")}; ${keep}`,
			409,
		);
}

export interface ForeignKeyState {
	schema: string;
	table: string;
	name: string;
	type: string;
	validated: boolean;
	def: string;
}

/** Live catalog state of a named constraint on a table. */
export async function foreignKeyState(
	query: PgQuery,
	schema: string,
	table: string,
	name: string,
): Promise<ForeignKeyState | undefined> {
	const result = await query(
		`SELECT n.nspname AS schema,
			c.relname AS table_name,
			con.conname AS name,
			con.contype::text AS type,
			con.convalidated AS validated,
			pg_get_constraintdef(con.oid) AS def
		FROM pg_constraint con
		JOIN pg_class c ON c.oid = con.conrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE con.conname = $1 AND c.relname = $2 AND n.nspname = $3`,
		[name, table, schema],
	);
	const row = result.rows[0];
	if (!row) return undefined;
	return {
		schema: String(row.schema),
		table: String(row.table_name),
		name: String(row.name),
		type: String(row.type),
		validated: row.validated === true,
		def: String(row.def),
	};
}

/** Exact pg_get_constraintdef match for a reviewed foreign key, which must be validated. */
export function assertForeignKeyMatches(
	expected: ReviewedForeignKeyExpectation,
	state: ForeignKeyState,
): void {
	const where = `Constraint ${state.name} on ${state.schema}.${state.table}`;
	if (
		state.type !== "f" ||
		!state.validated ||
		state.def !== expected.expectedDef
	)
		throw new RolloutError(
			`${where} differs from the reviewed foreign key ` +
				`(actual: type=${state.type} convalidated=${state.validated} ${state.def}; ` +
				`expected: type=f convalidated=true ${expected.expectedDef}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
}

export interface RolloutOptions {
	/** Per-statement lock_timeout in milliseconds (default 10_000). */
	lockTimeoutMs?: number;
	/** Attempts per statement before failing (default 3). */
	maxAttempts?: number;
	/** Delay between attempts in milliseconds (default 250). */
	retryDelayMs?: number;
	/** Lease duration in milliseconds for the Postgres rollout lock (default 300_000). */
	leaseTtlMs?: number;
	/** Test hook: replaces the real timer. */
	wait?: (ms: number) => Promise<unknown>;
	/** Test seam: override the certified migration manifest. */
	migrations?: { name: string; sql: string }[];
	/** Test seam: override the reviewed additive migration registry. */
	reviewedMigrations?: Readonly<Record<string, ReviewedAdditiveMigration>>;
}

export interface StatementReceipt {
	kind: ReviewedStatementExpectation["kind"];
	name: string;
	outcome: "created" | "preserved" | "verified";
	retries: number;
	schema?: string;
	version?: string;
	table?: string;
	columns?: number;
	def?: string;
	exprs?: string | null;
	pred?: string | null;
	ready?: boolean;
	valid?: boolean;
	live?: boolean;
}
export interface MigrationReceipt {
	migration: string;
	sha256: string;
	ledgered: "applied" | "already_applied";
	statements: StatementReceipt[];
}
export interface RolloutResult {
	scoped: true;
	applied: string[];
	alreadyApplied: number;
	total: number;
	migrations: MigrationReceipt[];
}

const defaultWait = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

async function runWithRetry(
	run: () => Promise<unknown>,
	attempts: number,
	delayMs: number,
	wait: (ms: number) => Promise<unknown>,
): Promise<number> {
	let retries = 0;
	for (;;) {
		try {
			await run();
			return retries;
		} catch (error) {
			if (!isRetryableLockError(error) || retries + 1 >= attempts) throw error;
			retries += 1;
			if (delayMs > 0) await wait(delayMs);
		}
	}
}

async function executeAdditiveStatement(
	query: PgQuery,
	statement: string,
	concurrently: boolean,
	lockTimeoutMs: number,
): Promise<void> {
	if (concurrently) {
		await query(statement, []);
		return;
	}
	const trimmed = statement.trim().replace(/;+\s*$/, "");
	try {
		await query(
			`BEGIN; SET LOCAL lock_timeout = '${lockTimeoutMs}ms'; ${trimmed}; COMMIT;`,
			[],
		);
	} catch (error) {
		await query("ROLLBACK", []).catch(() => undefined);
		throw error;
	}
}

interface PlannedReviewedMigration {
	migration: { name: string; sql: string };
	sha256: string;
	reviewed: ReviewedAdditiveMigration;
	statements: {
		statement: string;
		expected: ReviewedStatementExpectation;
	}[];
	/** Reviewed foreign key names per created table ("schema.table"). */
	foreignKeysByTable: Map<string, Set<string>>;
}

function planReviewedMigrations(
	only: string[],
	manifest: { name: string; sql: string }[],
	reviewedRegistry: Readonly<Record<string, ReviewedAdditiveMigration>>,
): PlannedReviewedMigration[] {
	if (!Array.isArray(only) || only.length === 0)
		throw new RolloutError('"only" must name at least one migration', 400);
	const requested = new Set(only);
	if (requested.size !== only.length)
		throw new RolloutError('"only" must not contain duplicate names', 400);

	const unknown = [...requested].filter(
		(name) => !manifest.some((m) => m.name === name),
	);
	if (unknown.length > 0)
		throw new RolloutError(
			`"only" names no certified migration: ${unknown.join(", ")}`,
			400,
		);

	const unreviewed = [...requested].filter((name) => !reviewedRegistry[name]);
	if (unreviewed.length > 0)
		throw new RolloutError(
			`"only" names migration(s) not in the reviewed additive allowlist: ${unreviewed.join(", ")}`,
			400,
		);

	const planned: PlannedReviewedMigration[] = [];
	for (const migration of manifest) {
		if (!requested.has(migration.name)) continue;
		const reviewed = reviewedRegistry[migration.name]!;
		const actualSha = migrationSha256(migration.sql);
		if (actualSha !== reviewed.sha256) {
			throw new RolloutError(
				`Migration ${migration.name} digest mismatch ` +
					`(actual: ${actualSha}; reviewed: ${reviewed.sha256})`,
				409,
			);
		}
		const chunks = splitStatements(migration.sql);
		if (chunks.length === 0) {
			throw new RolloutError(
				`Migration ${migration.name} contains no statements`,
				400,
			);
		}
		if (chunks.length !== reviewed.statements.length) {
			throw new RolloutError(
				`Migration ${migration.name} statement count (${chunks.length}) ` +
					`does not match reviewed count (${reviewed.statements.length})`,
				409,
			);
		}
		const statements: PlannedReviewedMigration["statements"] = [];
		const createdTables = new Set<string>();
		const foreignKeysByTable = new Map<string, Set<string>>();
		for (let i = 0; i < chunks.length; i += 1) {
			const statement = chunks[i]!;
			const expected = reviewed.statements[i]!;
			const classified = classifyStatement(statement);
			if (classified.kind === "other") {
				throw new RolloutError(
					`Migration ${migration.name} is not additive; the scoped ` +
						`rollout refuses this statement: ${statement.slice(0, 160)}`,
					400,
				);
			}
			if (classified.kind !== expected.kind) {
				throw new RolloutError(
					`Migration ${migration.name} statement #${i + 1} classified as ` +
						`${classified.kind}, expected ${expected.kind}`,
					409,
				);
			}
			if (
				isReviewedAlter(classified) &&
				isReviewedAlter(expected) &&
				(classified.schema !== expected.schema ||
					classified.name !== expected.name ||
					classified.table !== expected.table ||
					classified.functionName !== expected.functionName ||
					(classified.kind === "addColumn" &&
						expected.kind === "addColumn" &&
						JSON.stringify(classified.column ?? null) !==
							JSON.stringify(expected.column ?? null)))
			) {
				throw new RolloutError(
					`Migration ${migration.name} statement #${i + 1} does not match the reviewed ${expected.kind} target`,
					409,
				);
			}
			if (
				classified.kind === "extension" &&
				expected.kind === "extension" &&
				classified.name !== expected.name
			) {
				throw new RolloutError(
					`Migration ${migration.name} statement #${i + 1} creates extension ` +
						`${classified.name}, expected ${expected.name}`,
					409,
				);
			}
			if (classified.kind === "table" && expected.kind === "table") {
				if (
					classified.schema !== expected.schema ||
					classified.name !== expected.name
				) {
					throw new RolloutError(
						`Migration ${migration.name} statement #${i + 1} creates table ` +
							`${classified.schema}.${classified.name}, expected ${expected.schema}.${expected.name}`,
						409,
					);
				}
				createdTables.add(`${expected.schema}.${expected.name}`);
			}
			if (classified.kind === "foreignKey" && expected.kind === "foreignKey") {
				if (
					classified.schema !== expected.schema ||
					classified.table !== expected.table ||
					classified.name !== expected.name
				) {
					throw new RolloutError(
						`Migration ${migration.name} statement #${i + 1} foreign key header ` +
							`does not match reviewed expectation for ${expected.name}`,
						409,
					);
				}
				const tableKey = `${expected.schema}.${expected.table}`;
				if (!createdTables.has(tableKey)) {
					throw new RolloutError(
						`Migration ${migration.name} statement #${i + 1} adds foreign key ` +
							`${expected.name} to ${tableKey}, which an earlier statement of ` +
							`the same reviewed migration does not create`,
						400,
					);
				}
				const names = foreignKeysByTable.get(tableKey) ?? new Set<string>();
				names.add(expected.name);
				foreignKeysByTable.set(tableKey, names);
			}
			if (classified.kind === "index" && expected.kind === "index") {
				if (
					classified.index.name !== expected.name ||
					classified.index.schema !== expected.schema ||
					classified.index.table !== expected.table ||
					classified.index.method !== expected.method ||
					classified.index.unique !== expected.unique ||
					classified.index.concurrently !== expected.concurrently
				) {
					throw new RolloutError(
						`Migration ${migration.name} statement #${i + 1} index header ` +
							`does not match reviewed expectation for ${expected.name}`,
						409,
					);
				}
			}
			statements.push({ statement, expected });
		}
		planned.push({
			migration,
			sha256: actualSha,
			reviewed,
			statements,
			foreignKeysByTable,
		});
	}
	return planned;
}

export async function applySchemaScoped(
	query: PgQuery,
	only: string[],
	options: RolloutOptions = {},
): Promise<RolloutResult> {
	const manifest = options.migrations ?? CORE_COPY_MIGRATIONS;
	const reviewedRegistry =
		options.reviewedMigrations ?? REVIEWED_ADDITIVE_MIGRATIONS;

	// Preflight every requested migration (allowlist, immutable SHA-256 digest,
	// and statement classification) before acquiring any lock or running any DDL.
	const planned = planReviewedMigrations(only, manifest, reviewedRegistry);

	const lockTimeoutMs = Math.max(
		1,
		Math.trunc(options.lockTimeoutMs ?? 10_000),
	);
	const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? 3));
	const retryDelayMs = Math.max(0, Math.trunc(options.retryDelayMs ?? 250));
	const wait = options.wait ?? defaultWait;

	return withSchemaRolloutLock(
		query,
		"scoped",
		async (lock) => {
			await query(
				`CREATE TABLE IF NOT EXISTS core_copy_migrations (
					name text PRIMARY KEY,
					applied_at timestamptz NOT NULL DEFAULT now()
				)`,
				[],
			);
			const applied = await query(`SELECT name FROM core_copy_migrations`, []);
			const done = new Set(applied.rows.map((row) => String(row.name)));
			const result: RolloutResult = {
				scoped: true,
				applied: [],
				alreadyApplied: 0,
				total: manifest.length,
				migrations: [],
			};
			const verifyTable = (
				expected: ReviewedTableExpectation,
				foreignKeysByTable: Map<string, Set<string>>,
				state: TableState,
				outcome: StatementReceipt["outcome"],
				retries: number,
			): StatementReceipt => {
				assertTableMatches(
					expected,
					state,
					foreignKeysByTable.get(`${expected.schema}.${expected.name}`) ??
						new Set<string>(),
				);
				return {
					kind: "table",
					name: state.name,
					schema: state.schema,
					columns: state.columns.length,
					outcome,
					retries,
				};
			};
			const verifyForeignKey = (
				expected: ReviewedForeignKeyExpectation,
				state: ForeignKeyState,
				outcome: StatementReceipt["outcome"],
				retries: number,
			): StatementReceipt => {
				assertForeignKeyMatches(expected, state);
				return {
					kind: "foreignKey",
					name: state.name,
					schema: state.schema,
					table: state.table,
					def: state.def,
					outcome,
					retries,
				};
			};
			const runDdl = async (
				migrationName: string,
				statement: string,
				concurrently: boolean,
			): Promise<number> => {
				try {
					return await runWithRetry(
						() =>
							executeAdditiveStatement(
								query,
								statement,
								concurrently,
								lockTimeoutMs,
							),
						maxAttempts,
						retryDelayMs,
						wait,
					);
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					throw new RolloutError(
						`Migration ${migrationName} failed: ${message}\n` +
							statement.slice(0, 200),
					);
				}
			};
			for (const {
				migration,
				sha256,
				statements,
				foreignKeysByTable,
			} of planned) {
				const alreadyLedgered = done.has(migration.name);
				const receipt: MigrationReceipt = {
					migration: migration.name,
					sha256,
					ledgered: alreadyLedgered ? "already_applied" : "applied",
					statements: [],
				};
				if (alreadyLedgered) {
					// Replay validation: never skip catalog/extension checks for
					// previously ledgered migrations.
					for (const { expected } of statements) {
						if (isReviewedAlter(expected)) {
							receipt.statements.push(
								await applyReviewedAlter(query, expected),
							);
							continue;
						}
						if (expected.kind === "table") {
							const existing = await tableState(
								query,
								expected.name,
								expected.schema,
							);
							if (!existing) {
								throw new RolloutError(
									`Migration ${migration.name} is ledgered in core_copy_migrations, ` +
										`but table ${expected.schema}.${expected.name} is absent`,
									409,
								);
							}
							receipt.statements.push(
								verifyTable(
									expected,
									foreignKeysByTable,
									existing,
									"verified",
									0,
								),
							);
							continue;
						}
						if (expected.kind === "foreignKey") {
							const existing = await foreignKeyState(
								query,
								expected.schema,
								expected.table,
								expected.name,
							);
							if (!existing) {
								throw new RolloutError(
									`Migration ${migration.name} is ledgered in core_copy_migrations, ` +
										`but foreign key ${expected.name} on ${expected.schema}.${expected.table} is absent`,
									409,
								);
							}
							receipt.statements.push(
								verifyForeignKey(expected, existing, "verified", 0),
							);
							continue;
						}
						if (expected.kind === "extension") {
							const existing = await extensionState(query, expected.name);
							if (!existing) {
								throw new RolloutError(
									`Migration ${migration.name} is ledgered in core_copy_migrations, ` +
										`but extension ${expected.name} is absent`,
									409,
								);
							}
							assertExtensionMatches(expected, existing);
							receipt.statements.push({
								kind: "extension",
								name: existing.name,
								schema: existing.schema,
								version: existing.version,
								outcome: "verified",
								retries: 0,
							});
							continue;
						}
						await assertNoActiveBuild(query, expected.name, expected.schema);
						const existing = await indexState(
							query,
							expected.name,
							expected.schema,
						);
						if (!existing) {
							throw new RolloutError(
								`Migration ${migration.name} is ledgered in core_copy_migrations, ` +
									`but index ${expected.schema}.${expected.name} is absent`,
								409,
							);
						}
						assertIndexMatches(expected, existing);
						receipt.statements.push({
							kind: "index",
							name: existing.name,
							outcome: "verified",
							retries: 0,
							def: existing.def,
							exprs: existing.exprs,
							pred: existing.pred,
							ready: existing.ready,
							valid: existing.valid,
							live: existing.live,
						});
					}
					result.alreadyApplied += 1;
					result.migrations.push(receipt);
					continue;
				}

				for (const { statement, expected } of statements) {
					await lock.renew();
					if (isReviewedAlter(expected)) {
						receipt.statements.push(
							await applyReviewedAlter(query, expected, () =>
								runDdl(migration.name, statement, false),
							),
						);
						continue;
					}
					if (expected.kind === "table") {
						const existing = await tableState(
							query,
							expected.name,
							expected.schema,
						);
						if (existing) {
							// A table that already exists is never dropped or altered:
							// it is preserved only when it matches exactly.
							receipt.statements.push(
								verifyTable(
									expected,
									foreignKeysByTable,
									existing,
									"preserved",
									0,
								),
							);
							continue;
						}
						const retries = await runDdl(migration.name, statement, false);
						const created = await tableState(
							query,
							expected.name,
							expected.schema,
						);
						if (!created)
							throw new RolloutError(
								`Table ${expected.schema}.${expected.name} is absent after its statement in ` +
									`${migration.name}`,
								500,
							);
						receipt.statements.push(
							verifyTable(
								expected,
								foreignKeysByTable,
								created,
								"created",
								retries,
							),
						);
						continue;
					}
					if (expected.kind === "foreignKey") {
						const existing = await foreignKeyState(
							query,
							expected.schema,
							expected.table,
							expected.name,
						);
						if (existing) {
							receipt.statements.push(
								verifyForeignKey(expected, existing, "preserved", 0),
							);
							continue;
						}
						const retries = await runDdl(migration.name, statement, false);
						const created = await foreignKeyState(
							query,
							expected.schema,
							expected.table,
							expected.name,
						);
						if (!created)
							throw new RolloutError(
								`Foreign key ${expected.name} on ${expected.schema}.${expected.table} is absent ` +
									`after its statement in ${migration.name}`,
								500,
							);
						receipt.statements.push(
							verifyForeignKey(expected, created, "created", retries),
						);
						continue;
					}
					if (expected.kind === "extension") {
						const existing = await extensionState(query, expected.name);
						if (existing) {
							assertExtensionMatches(expected, existing);
							receipt.statements.push({
								kind: "extension",
								name: existing.name,
								schema: existing.schema,
								version: existing.version,
								outcome: "preserved",
								retries: 0,
							});
							continue;
						}
						const retries = await runWithRetry(
							() =>
								executeAdditiveStatement(
									query,
									statement,
									false,
									lockTimeoutMs,
								),
							maxAttempts,
							retryDelayMs,
							wait,
						);
						const created = await extensionState(query, expected.name);
						if (!created)
							throw new RolloutError(
								`Extension ${expected.name} is absent after its ` +
									`statement in ${migration.name}`,
								500,
							);
						assertExtensionMatches(expected, created);
						receipt.statements.push({
							kind: "extension",
							name: created.name,
							schema: created.schema,
							version: created.version,
							outcome: "created",
							retries,
						});
						continue;
					}

					await assertNoActiveBuild(query, expected.name, expected.schema);
					const existing = await indexState(
						query,
						expected.name,
						expected.schema,
					);
					if (existing) {
						assertIndexMatches(expected, existing);
						receipt.statements.push({
							kind: "index",
							name: existing.name,
							outcome: "preserved",
							retries: 0,
							def: existing.def,
							exprs: existing.exprs,
							pred: existing.pred,
							ready: existing.ready,
							valid: existing.valid,
							live: existing.live,
						});
						continue;
					}
					const retries = await runDdl(
						migration.name,
						statement,
						expected.concurrently,
					);
					const created = await indexState(
						query,
						expected.name,
						expected.schema,
					);
					if (!created)
						throw new RolloutError(
							`Index ${expected.schema}.${expected.name} is absent after its statement in ` +
								`${migration.name}`,
							500,
						);
					assertIndexMatches(expected, created);
					receipt.statements.push({
						kind: "index",
						name: created.name,
						outcome: "created",
						retries,
						def: created.def,
						exprs: created.exprs,
						pred: created.pred,
						ready: created.ready,
						valid: created.valid,
						live: created.live,
					});
				}
				await lock.renew();
				await query(
					`INSERT INTO core_copy_migrations (name) VALUES ($1)
					ON CONFLICT (name) DO NOTHING`,
					[migration.name],
				);
				result.applied.push(migration.name);
				result.migrations.push(receipt);
			}
			return result;
		},
		{ leaseTtlMs: options.leaseTtlMs },
	);
}
