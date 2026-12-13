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
import type { PgQuery } from "../../../scripts/db/core-copy.ts";
import { isRetryableLockError } from "./capture.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";
import { REVIEWED_ADDITIVE_MIGRATIONS } from "./schema-reviewed-migrations.ts";
import {
	withSchemaRolloutLock,
	type SchemaLockHandle,
} from "./schema-rollout-lock.ts";
import { RolloutError } from "./schema-rollout.ts";
import {
	assertExtensionMatches,
	assertForeignKeyMatches,
	assertIndexMatches,
	assertNoActiveBuild,
	assertTableMatches,
	extensionState,
	foreignKeyState,
	indexState,
	tableState,
	type ForeignKeyState,
	type TableState,
} from "./schema-state-checks.ts";
import {
	applyReviewedAlter,
	classifyStatement,
	isReviewedAlter,
	migrationSha256,
	splitStatements,
	type ReviewedAdditiveMigration,
	type ReviewedForeignKeyExpectation,
	type ReviewedStatementExpectation,
	type ReviewedTableExpectation,
	type StatementReceipt,
} from "./schema-statements.ts";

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

interface SchemaApplyContext {
	query: PgQuery;
	lock: SchemaLockHandle;
	lockTimeoutMs: number;
	maxAttempts: number;
	retryDelayMs: number;
	wait: (ms: number) => Promise<unknown>;
}

function verifyTable(
	expected: ReviewedTableExpectation,
	foreignKeysByTable: Map<string, Set<string>>,
	state: TableState,
	outcome: StatementReceipt["outcome"],
	retries: number,
): StatementReceipt {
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
}

function verifyForeignKey(
	expected: ReviewedForeignKeyExpectation,
	state: ForeignKeyState,
	outcome: StatementReceipt["outcome"],
	retries: number,
): StatementReceipt {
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
}

async function runMigrationDdl(
	context: SchemaApplyContext,
	migrationName: string,
	statement: string,
	concurrently: boolean,
): Promise<number> {
	try {
		return await runWithRetry(
			() =>
				executeAdditiveStatement(
					context.query,
					statement,
					concurrently,
					context.lockTimeoutMs,
				),
			context.maxAttempts,
			context.retryDelayMs,
			context.wait,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new RolloutError(
			`Migration ${migrationName} failed: ${message}\n${statement.slice(0, 200)}`,
		);
	}
}

/** Recheck every catalog expectation before returning a receipt for ledgered work. */
async function verifyLedgeredMigration(
	query: PgQuery,
	planned: PlannedReviewedMigration,
): Promise<MigrationReceipt> {
	const { migration, sha256, statements, foreignKeysByTable } = planned;
	const receipt: MigrationReceipt = {
		migration: migration.name,
		sha256,
		ledgered: "already_applied",
		statements: [],
	};

	for (const { expected } of statements) {
		if (isReviewedAlter(expected)) {
			receipt.statements.push(await applyReviewedAlter(query, expected));
			continue;
		}
		if (expected.kind === "table") {
			const existing = await tableState(query, expected.name, expected.schema);
			if (!existing) {
				throw new RolloutError(
					`Migration ${migration.name} is ledgered in core_copy_migrations, ` +
						`but table ${expected.schema}.${expected.name} is absent`,
					409,
				);
			}
			receipt.statements.push(
				verifyTable(expected, foreignKeysByTable, existing, "verified", 0),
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
		const existing = await indexState(query, expected.name, expected.schema);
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
	return receipt;
}

/** Apply each statement, validate its resulting catalog state, and ledger success. */
async function applyUnledgeredMigration(
	context: SchemaApplyContext,
	planned: PlannedReviewedMigration,
): Promise<MigrationReceipt> {
	const { query, lock, lockTimeoutMs, maxAttempts, retryDelayMs, wait } =
		context;
	const { migration, sha256, statements, foreignKeysByTable } = planned;
	const receipt: MigrationReceipt = {
		migration: migration.name,
		sha256,
		ledgered: "applied",
		statements: [],
	};

	for (const { statement, expected } of statements) {
		await lock.renew();
		if (isReviewedAlter(expected)) {
			receipt.statements.push(
				await applyReviewedAlter(query, expected, () =>
					runMigrationDdl(context, migration.name, statement, false),
				),
			);
			continue;
		}
		if (expected.kind === "table") {
			const existing = await tableState(query, expected.name, expected.schema);
			if (existing) {
				// A table that already exists is never dropped or altered:
				// it is preserved only when it matches exactly.
				receipt.statements.push(
					verifyTable(expected, foreignKeysByTable, existing, "preserved", 0),
				);
				continue;
			}
			const retries = await runMigrationDdl(
				context,
				migration.name,
				statement,
				false,
			);
			const created = await tableState(query, expected.name, expected.schema);
			if (!created)
				throw new RolloutError(
					`Table ${expected.schema}.${expected.name} is absent after its statement in ` +
						`${migration.name}`,
					500,
				);
			receipt.statements.push(
				verifyTable(expected, foreignKeysByTable, created, "created", retries),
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
			const retries = await runMigrationDdl(
				context,
				migration.name,
				statement,
				false,
			);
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
				() => executeAdditiveStatement(query, statement, false, lockTimeoutMs),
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
		const existing = await indexState(query, expected.name, expected.schema);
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
		const retries = await runMigrationDdl(
			context,
			migration.name,
			statement,
			expected.concurrently,
		);
		const created = await indexState(query, expected.name, expected.schema);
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
	return receipt;
}

/** Prepare the ledger, validate replays, and apply only migrations not yet recorded. */
async function runSchemaScopedStages(
	query: PgQuery,
	planned: PlannedReviewedMigration[],
	manifestLength: number,
	context: Omit<SchemaApplyContext, "lock" | "query">,
	lock: SchemaLockHandle,
): Promise<RolloutResult> {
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
		total: manifestLength,
		migrations: [],
	};
	const executionContext: SchemaApplyContext = { ...context, query, lock };

	for (const migration of planned) {
		if (done.has(migration.migration.name)) {
			result.alreadyApplied += 1;
			result.migrations.push(await verifyLedgeredMigration(query, migration));
			continue;
		}
		result.migrations.push(
			await applyUnledgeredMigration(executionContext, migration),
		);
		result.applied.push(migration.migration.name);
	}
	return result;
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
	const context = { lockTimeoutMs, maxAttempts, retryDelayMs, wait };

	return withSchemaRolloutLock(
		query,
		"scoped",
		(lock) =>
			runSchemaScopedStages(query, planned, manifest.length, context, lock),
		{ leaseTtlMs: options.leaseTtlMs },
	);
}
