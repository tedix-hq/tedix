/**
 * The Postgres migration ledger `core_copy_migrations` (the API's schema gate
 * reads its names) and the step ledger for migrations that cannot run in one
 * transaction. Every row this runner writes carries the SHA-256 of the exact
 * migration file. Rows written before digests existed keep sha256 NULL and
 * are reported as historical and unverified, never backfilled as verified.
 */
import { createHash } from "node:crypto";
import type { PgQuery } from "../core-copy-types.ts";
import { RolloutError } from "./errors.ts";

export function migrationSha256(sql: string): string {
	return createHash("sha256").update(sql).digest("hex");
}

export interface LedgerRow {
	name: string;
	sha256: string | null;
}

export interface LedgerHistory {
	/** Ledgered migrations whose recorded digest matches the manifest. */
	verified: number;
	/** Ledgered before digests were recorded: applied, but not checked against the file. */
	unverifiedHistorical: string[];
}

export async function prepareLedger(query: PgQuery): Promise<void> {
	await query(
		`CREATE TABLE IF NOT EXISTS core_copy_migrations (
			name text PRIMARY KEY,
			applied_at timestamptz NOT NULL DEFAULT now(),
			sha256 text
		)`,
		[],
	);
	// ALTER TABLE takes an exclusive lock even when the column exists, and the
	// API's schema gate reads this table, so add the column only once.
	const column = await query(
		`SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('core_copy_migrations')
			AND attname = 'sha256' AND NOT attisdropped`,
		[],
	);
	if (column.rows.length === 0)
		await query(
			`ALTER TABLE core_copy_migrations ADD COLUMN IF NOT EXISTS sha256 text`,
			[],
		);
	await query(
		`CREATE TABLE IF NOT EXISTS core_copy_migration_steps (
			name text NOT NULL,
			step integer NOT NULL,
			migration_sha256 text NOT NULL,
			kind text NOT NULL,
			applied_at timestamptz DEFAULT now(),
			PRIMARY KEY (name, step)
		)`,
		[],
	);
}

export async function readLedger(
	query: PgQuery,
): Promise<Map<string, LedgerRow>> {
	const result = await query(
		`SELECT name, sha256 FROM core_copy_migrations`,
		[],
	);
	return new Map(
		result.rows.map((row) => [
			String(row.name),
			{
				name: String(row.name),
				sha256: row.sha256 === null ? null : String(row.sha256),
			},
		]),
	);
}

/**
 * Refuses when a ledgered migration's file changed since it was applied:
 * editing applied history never reaches a database that already ran the old
 * text. A new migration is the only way to change applied schema.
 */
export function checkHistory(
	ledger: Map<string, LedgerRow>,
	manifest: readonly { name: string; sql: string }[],
): LedgerHistory {
	const history: LedgerHistory = { verified: 0, unverifiedHistorical: [] };
	const changed: string[] = [];
	for (const migration of manifest) {
		const row = ledger.get(migration.name);
		if (!row) continue;
		if (row.sha256 === null) {
			history.unverifiedHistorical.push(migration.name);
			continue;
		}
		const actual = migrationSha256(migration.sql);
		if (actual === row.sha256) history.verified += 1;
		else
			changed.push(
				`${migration.name} (applied ${row.sha256}; manifest ${actual})`,
			);
	}
	if (changed.length > 0)
		throw new RolloutError(
			`Applied migration history changed: ${changed.join(", ")}. Restore the ` +
				`applied file and put the change in a new migration`,
			409,
		);
	return history;
}

/** Inserts the ledger row and fails when another writer already recorded it. */
export async function insertLedgerRow(
	query: PgQuery,
	name: string,
	sha256: string,
): Promise<void> {
	const inserted = await query(
		`INSERT INTO core_copy_migrations (name, sha256) VALUES ($1, $2)
		ON CONFLICT (name) DO NOTHING
		RETURNING name`,
		[name, sha256],
	);
	if (inserted.rows.length !== 1)
		throw new RolloutError(
			`Migration ${name} was recorded by another writer during this rollout`,
			409,
		);
}

/** Reads the committed ledger row back and checks its digest. */
export async function readBackLedgerRow(
	query: PgQuery,
	name: string,
	sha256: string,
): Promise<string> {
	const result = await query(
		`SELECT sha256, applied_at FROM core_copy_migrations WHERE name = $1`,
		[name],
	);
	const row = result.rows[0];
	if (!row || row.sha256 !== sha256)
		throw new RolloutError(
			`Migration ${name} ledger row did not read back with digest ${sha256}`,
			500,
		);
	return new Date(row.applied_at as string | Date).toISOString();
}

export interface StepRow {
	step: number;
	migrationSha256: string;
	kind: string;
	finished: boolean;
}

export async function readSteps(
	query: PgQuery,
	name: string,
): Promise<Map<number, StepRow>> {
	const result = await query(
		`SELECT step, migration_sha256, kind, applied_at IS NOT NULL AS finished
		FROM core_copy_migration_steps WHERE name = $1`,
		[name],
	);
	return new Map(
		result.rows.map((row) => [
			Number(row.step),
			{
				step: Number(row.step),
				migrationSha256: String(row.migration_sha256),
				kind: String(row.kind),
				finished: row.finished === true,
			},
		]),
	);
}

export async function insertStepRow(
	query: PgQuery,
	name: string,
	step: number,
	migrationSha256: string,
	kind: string,
	finished = true,
): Promise<void> {
	await query(
		`INSERT INTO core_copy_migration_steps (name, step, migration_sha256, kind, applied_at)
		VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN now() END)`,
		[name, step, migrationSha256, kind, finished],
	);
}

export async function finishIndexStep(
	query: PgQuery,
	name: string,
	step: number,
): Promise<void> {
	await query(
		`UPDATE core_copy_migration_steps SET applied_at = now()
		WHERE name = $1 AND step = $2 AND applied_at IS NULL`,
		[name, step],
	);
}
