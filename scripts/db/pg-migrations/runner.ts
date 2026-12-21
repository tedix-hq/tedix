/**
 * Ordinary Postgres migration runner: applies pending drizzle-pg migrations in
 * name order under the shared rollout lease, ledgers each one with the SHA-256
 * of its file, and returns a receipt per applied migration.
 *
 * - History: every ledgered migration with a recorded digest must still match
 *   its file, or the call refuses before any DDL (409). Rows ledgered before
 *   digests existed are reported as `unverifiedHistorical`.
 * - Deferred migrations never run unless named in `allowDeferred` or
 *   `deferredOnly`, and only when their file matches the pinned digest.
 * - Transactional and transaction-owning files run with their ledger row in
 *   one transaction: an interruption leaves neither schema nor ledger changed,
 *   and the next call applies the migration from the start.
 * - Files with CONCURRENTLY statements, and deferred files marked
 *   `commitPerChunk`, run step by step. Every other step
 *   commits atomically with its step row; an index step is checked against the
 *   catalog before it runs and read back after. A rerun skips recorded steps,
 *   keeps a healthy index the interrupted run built only when its definition
 *   matches what the statement builds (rendered on an empty temporary copy of
 *   the table), and refuses an invalid or different one instead of dropping it.
 *
 * The `fault` option is a test seam that throws at a named point so tests can
 * prove resumption; production callers leave it unset.
 */
import type { PgQuery } from "../core-copy-types.ts";
import { RolloutError } from "./errors.ts";
import {
	checkHistory,
	finishIndexStep,
	insertLedgerRow,
	insertStepRow,
	prepareLedger,
	readBackLedgerRow,
	readLedger,
	readSteps,
	type LedgerHistory,
} from "./ledger.ts";
import { withSchemaRolloutLock, type SchemaLockHandle } from "./lock.ts";
import {
	chunkText,
	planMigration,
	type MigrationPlan,
	type StepwiseStep,
} from "./sql-script.ts";
import { assertNoActiveBuild, indexState } from "./state-checks.ts";
import { migrationSha256 } from "./statements.ts";

export interface MigrationFile {
	name: string;
	sql: string;
}

export interface DeferredMigration {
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
	/**
	 * Each chunk commits on its own with a step row, for a reviewed file whose
	 * chunks must not share a transaction (NOT VALID, then VALIDATE).
	 */
	commitPerChunk?: true;
}

export type FaultPoint =
	| { stage: "after-chunk"; migration: string; chunk: number }
	| { stage: "before-index-receipt"; migration: string; chunk: number }
	| { stage: "before-ledger"; migration: string }
	| { stage: "before-receipt" };

export interface ApplyMigrationsOptions {
	migrations: readonly MigrationFile[];
	deferred: Readonly<Record<string, DeferredMigration>>;
	/** Authorizes these deferred migrations alongside every regular one. */
	allowDeferred?: string[];
	/** Applies exactly these deferred migrations, only when nothing regular is pending. */
	deferredOnly?: string[];
	/** Applies every pending regular migration and leaves deferred ones pending. */
	regularOnly?: boolean;
	leaseTtlMs?: number;
	/** Test seam: throw from here to interrupt the run at that point. */
	fault?: (point: FaultPoint) => void | Promise<void>;
}

export type StepReceipt =
	| {
			step: number;
			kind: StepwiseStep["kind"];
			outcome: "recorded";
	  }
	| { step: number; kind: "transactional"; outcome: "applied" }
	| {
			step: number;
			kind: "create-index-concurrently";
			outcome: "created" | "preserved";
			index: string;
			def: string;
	  }
	| {
			step: number;
			kind: "drop-index-concurrently";
			outcome: "dropped" | "absent";
			index: string;
	  };

export interface MigrationRunReceipt {
	migration: string;
	sha256: string;
	mode: MigrationPlan["mode"];
	appliedAt: string;
	steps?: StepReceipt[];
}

export interface ApplyMigrationsResult {
	applied: string[];
	alreadyApplied: number;
	total: number;
	deferredPending?: string[];
	history: LedgerHistory;
	receipts: MigrationRunReceipt[];
}

interface PlannedMigration {
	file: MigrationFile;
	sha256: string;
	plan: MigrationPlan;
}

function migrationError(name: string, error: unknown, sql: string) {
	if (error instanceof RolloutError) return error;
	const message = error instanceof Error ? error.message : String(error);
	return new RolloutError(
		`Migration ${name} failed: ${message}\n${sql.slice(0, 200)}`,
		500,
	);
}

async function inTransaction(
	query: PgQuery,
	run: () => Promise<void>,
): Promise<void> {
	await query("BEGIN", []);
	try {
		await run();
	} catch (error) {
		await query("ROLLBACK", []).catch(() => undefined);
		throw error;
	}
	await query("COMMIT", []);
}

async function runChunk(query: PgQuery, name: string, statements: string[]) {
	const text = chunkText(statements);
	try {
		await query(text, []);
	} catch (error) {
		throw migrationError(name, error, text);
	}
}

function selectDeferred(
	options: ApplyMigrationsOptions,
): Set<string> | undefined {
	const named = options.deferredOnly ?? options.allowDeferred;
	if (named === undefined) return undefined;
	const key = options.deferredOnly ? "deferredOnly" : "allowDeferred";
	if (!Array.isArray(named) || named.length === 0)
		throw new RolloutError(
			`"${key}" must name at least one deferred migration`,
			400,
		);
	for (const name of named)
		if (!options.deferred[name])
			throw new RolloutError(
				`"${key}" names no deferred bundled migration: ${name}`,
				400,
			);
	return new Set(named);
}

/** Pending migrations this call runs, after the deferred-approval rules. */
function selectPending(
	options: ApplyMigrationsOptions,
	done: Set<string>,
	authorized: Set<string>,
): { pending: MigrationFile[]; held: string[] } {
	const isDeferred = (name: string) => Boolean(options.deferred[name]);
	let pending = options.migrations.filter((m) => !done.has(m.name));
	if (options.deferredOnly !== undefined) {
		// Only the named deferred migrations, and only when no regular migration
		// is waiting, so nothing runs out of order.
		const regular = pending.filter((m) => !isDeferred(m.name));
		if (regular.length > 0)
			throw new RolloutError(
				`"deferredOnly" refused because regular migration(s) are pending: ${regular.map((m) => m.name).join(", ")}`,
				409,
			);
		const notPending = [...authorized].filter(
			(name) => !pending.some((m) => m.name === name),
		);
		if (notPending.length > 0)
			throw new RolloutError(
				`"deferredOnly" names migration(s) that are not pending: ${notPending.join(", ")}`,
				409,
			);
		pending = pending.filter((m) => authorized.has(m.name));
	}
	let held: string[] = [];
	if (options.regularOnly) {
		held = pending.filter((m) => isDeferred(m.name)).map((m) => m.name);
		pending = pending.filter((m) => !isDeferred(m.name));
	}
	const blocked = pending.filter(
		(m) => isDeferred(m.name) && !authorized.has(m.name),
	);
	if (blocked.length > 0)
		throw new RolloutError(
			`Ordinary schema apply refused because deferred bundled migration(s) are pending: ${blocked.map((m) => m.name).join(", ")}. ` +
				`Use {"only": [...]} for reviewed additive migrations or explicitly authorize via {"allowDeferred": [...]}`,
			409,
		);
	return { pending, held };
}

async function applyAtomically(
	query: PgQuery,
	lock: SchemaLockHandle,
	planned: PlannedMigration,
	chunks: string[][],
	fault: ApplyMigrationsOptions["fault"],
): Promise<void> {
	const { file, sha256 } = planned;
	await lock.renew();
	await inTransaction(query, async () => {
		for (const [index, statements] of chunks.entries()) {
			await runChunk(query, file.name, statements);
			await fault?.({
				stage: "after-chunk",
				migration: file.name,
				chunk: index,
			});
		}
		await fault?.({ stage: "before-ledger", migration: file.name });
		await insertLedgerRow(query, file.name, sha256);
	});
}

async function indexTable(query: PgQuery, table: string) {
	const result = await query(
		`SELECT n.nspname AS schema, c.relname AS name FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.oid = to_regclass($1)`,
		[table],
	);
	const row = result.rows[0];
	if (!row)
		throw new RolloutError(
			`Table ${table} for a concurrent index is absent`,
			409,
		);
	return { schema: String(row.schema), name: String(row.name) };
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;
const PROBE_TABLE = "core_copy_index_probe";
const PROBE_INDEX = "core_copy_index_probe_idx";

/**
 * pg_get_indexdef from its USING on; the index and table names come before
 * it, and a quoted name may itself contain " USING ".
 */
function indexBody(def: string): string {
	let quoted = false;
	for (let i = 0; i < def.length; i += 1) {
		if (def[i] === '"') quoted = !quoted;
		else if (!quoted && def.startsWith(" USING ", i)) return def.slice(i);
	}
	return def;
}

/**
 * The definition the step's statement produces, as PostgreSQL renders it:
 * the statement is built on an empty temporary copy of the table's columns in
 * a rolled-back transaction, so the real table is never scanned or changed.
 */
async function expectedIndexBody(
	query: PgQuery,
	migration: string,
	step: Extract<StepwiseStep, { kind: "create-index-concurrently" }>,
	table: { schema: string; name: string },
): Promise<string> {
	const statement = `CREATE ${step.unique ? "UNIQUE " : ""}INDEX ${PROBE_INDEX} ON pg_temp.${PROBE_TABLE}${step.tail}`;
	await query("BEGIN", []);
	try {
		await query(
			`CREATE TEMP TABLE ${PROBE_TABLE} (LIKE ${quoteIdent(table.schema)}.${quoteIdent(table.name)})`,
			[],
		);
		await query(statement, []);
		const result = await query(
			`SELECT pg_get_indexdef(to_regclass($1)) AS def`,
			[`pg_temp.${PROBE_INDEX}`],
		);
		return indexBody(String(result.rows[0]?.def));
	} catch (error) {
		throw migrationError(migration, error, statement);
	} finally {
		await query("ROLLBACK", []).catch(() => undefined);
	}
}

async function runIndexStep(
	query: PgQuery,
	migration: string,
	stepIndex: number,
	step: Extract<StepwiseStep, { kind: "create-index-concurrently" }>,
	sha256: string,
	resuming: boolean,
	fault: ApplyMigrationsOptions["fault"],
): Promise<StepReceipt> {
	const table = await indexTable(query, step.table);
	const { schema } = table;
	await assertNoActiveBuild(query, step.name, schema);
	const expected = await expectedIndexBody(query, migration, step, table);
	const existing = await indexState(query, step.name, schema);
	const healthy = (state: typeof existing) =>
		state !== undefined && state.ready && state.valid && state.live;
	const matches = (state: NonNullable<typeof existing>) =>
		state.unique === step.unique && indexBody(state.def) === expected;
	if (existing && !healthy(existing))
		throw new RolloutError(
			`Migration ${migration} index ${schema}.${step.name} exists but is not ` +
				`valid (an interrupted CONCURRENTLY build leaves it so). Inspect it, ` +
				`drop it with DROP INDEX CONCURRENTLY after review, then retry`,
			409,
		);
	if (
		existing &&
		(existing.table !== table.name ||
			existing.tableSchema !== schema ||
			(!resuming && !step.ifNotExists))
	)
		throw new RolloutError(
			`Migration ${migration} index ${schema}.${step.name} already exists without a matching build to resume`,
			409,
		);
	if (existing && !matches(existing))
		throw new RolloutError(
			`Migration ${migration} index ${schema}.${step.name} exists with a different ` +
				`definition (actual: ${existing.def}; the migration builds: ...${expected}). ` +
				`It is left in place; drop it with DROP INDEX CONCURRENTLY after review, then retry`,
			409,
		);
	// This row ties any interrupted build to the exact file and step.
	if (!resuming)
		await insertStepRow(query, migration, stepIndex, sha256, step.kind, false);
	if (!existing) {
		try {
			await query(step.statement, []);
		} catch (error) {
			throw migrationError(migration, error, step.statement);
		}
	}
	const after = await indexState(query, step.name, schema);
	if (
		!after ||
		!healthy(after) ||
		!matches(after) ||
		after.table !== table.name ||
		after.tableSchema !== schema
	)
		throw new RolloutError(
			`Migration ${migration} index ${schema}.${step.name} did not read back valid`,
			500,
		);
	await fault?.({
		stage: "before-index-receipt",
		migration,
		chunk: stepIndex,
	});
	await finishIndexStep(query, migration, stepIndex);
	return {
		step: stepIndex,
		kind: step.kind,
		outcome: existing ? "preserved" : "created",
		index: `${schema}.${step.name}`,
		def: after.def,
	};
}

async function indexExists(query: PgQuery, target: string): Promise<boolean> {
	const result = await query(`SELECT to_regclass($1) IS NOT NULL AS present`, [
		target,
	]);
	return result.rows[0]?.present === true;
}

async function runDropStep(
	query: PgQuery,
	migration: string,
	stepIndex: number,
	step: Extract<StepwiseStep, { kind: "drop-index-concurrently" }>,
): Promise<StepReceipt> {
	const present = await indexExists(query, step.target);
	if (present) {
		try {
			await query(step.statement, []);
		} catch (error) {
			throw migrationError(migration, error, step.statement);
		}
		if (await indexExists(query, step.target))
			throw new RolloutError(
				`Migration ${migration} index ${step.target} is still present after its drop`,
				500,
			);
	}
	return {
		step: stepIndex,
		kind: step.kind,
		outcome: present ? "dropped" : "absent",
		index: step.target,
	};
}

async function applyStepwise(
	query: PgQuery,
	lock: SchemaLockHandle,
	planned: PlannedMigration,
	steps: StepwiseStep[],
	fault: ApplyMigrationsOptions["fault"],
): Promise<StepReceipt[]> {
	const { file, sha256 } = planned;
	const recorded = await readSteps(query, file.name);
	const stale = [...recorded.values()].find(
		(row) => row.migrationSha256 !== sha256,
	);
	if (stale)
		throw new RolloutError(
			`Migration ${file.name} was partly applied from different SQL ` +
				`(step ${stale.step} recorded ${stale.migrationSha256}; manifest ${sha256}). ` +
				`Restore that file before resuming`,
			409,
		);
	const receipts: StepReceipt[] = [];
	for (const [index, step] of steps.entries()) {
		const previous = recorded.get(index);
		if (previous && previous.kind !== step.kind)
			throw new RolloutError(
				`Migration ${file.name} step ${index} was recorded as ${previous.kind}, not ${step.kind}`,
				409,
			);
		if (previous?.finished) {
			receipts.push({ step: index, kind: step.kind, outcome: "recorded" });
			continue;
		}
		await lock.renew();
		if (step.kind === "transactional") {
			await inTransaction(query, async () => {
				await runChunk(query, file.name, step.statements);
				await insertStepRow(query, file.name, index, sha256, step.kind);
			});
			receipts.push({ step: index, kind: step.kind, outcome: "applied" });
		} else if (step.kind === "create-index-concurrently") {
			receipts.push(
				await runIndexStep(
					query,
					file.name,
					index,
					step,
					sha256,
					Boolean(previous),
					fault,
				),
			);
		} else {
			receipts.push(await runDropStep(query, file.name, index, step));
			await insertStepRow(query, file.name, index, sha256, step.kind);
		}
		await fault?.({ stage: "after-chunk", migration: file.name, chunk: index });
	}
	await fault?.({ stage: "before-ledger", migration: file.name });
	await lock.renew();
	await insertLedgerRow(query, file.name, sha256);
	return receipts;
}

/** Plans every pending file and checks deferred digests before any DDL. */
function planPending(
	pending: MigrationFile[],
	deferred: ApplyMigrationsOptions["deferred"],
): PlannedMigration[] {
	return pending.map((file) => {
		const sha256 = migrationSha256(file.sql);
		const pinned = deferred[file.name];
		if (pinned && pinned.sha256 !== sha256)
			throw new RolloutError(
				`Deferred migration ${file.name} digest mismatch ` +
					`(actual: ${sha256}; expected: ${pinned.sha256})`,
				409,
			);
		return {
			file,
			sha256,
			plan: planMigration(file.name, file.sql, {
				commitPerChunk: pinned?.commitPerChunk,
			}),
		};
	});
}

export async function applyMigrations(
	query: PgQuery,
	options: ApplyMigrationsOptions,
): Promise<ApplyMigrationsResult> {
	const modes = [
		options.allowDeferred,
		options.deferredOnly,
		options.regularOnly ? true : undefined,
	];
	if (modes.filter((value) => value !== undefined).length > 1)
		throw new RolloutError(
			'"allowDeferred", "deferredOnly" and "regularOnly" cannot be combined',
			400,
		);
	const authorized = selectDeferred(options) ?? new Set<string>();
	const manifest = options.migrations;

	return withSchemaRolloutLock(
		query,
		"ordinary",
		async (lock) => {
			await prepareLedger(query);
			const ledger = await readLedger(query);
			const history = checkHistory(ledger, manifest);
			const { pending, held } = selectPending(
				options,
				new Set(ledger.keys()),
				authorized,
			);
			const planned = planPending(pending, options.deferred);

			const applied: string[] = [];
			const receipts: MigrationRunReceipt[] = [];
			for (const migration of planned) {
				const { file, sha256, plan } = migration;
				const steps =
					plan.mode === "stepwise"
						? await applyStepwise(
								query,
								lock,
								migration,
								plan.steps,
								options.fault,
							)
						: (await applyAtomically(
								query,
								lock,
								migration,
								plan.chunks,
								options.fault,
							),
							undefined);
				const appliedAt = await readBackLedgerRow(query, file.name, sha256);
				applied.push(file.name);
				receipts.push({
					migration: file.name,
					sha256,
					mode: plan.mode,
					appliedAt,
					...(steps ? { steps } : {}),
				});
			}
			await options.fault?.({ stage: "before-receipt" });
			return {
				applied,
				alreadyApplied: manifest.length - applied.length - held.length,
				total: manifest.length,
				...(options.regularOnly ? { deferredPending: held } : {}),
				history,
				receipts,
			};
		},
		{ leaseTtlMs: options.leaseTtlMs },
	);
}
