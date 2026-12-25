import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";

export async function readAppliedPostgresMigrations(db: DbQueryClient) {
	const rows = await db
		.select({ name: sql<string>`name`.as("name") })
		.from(sql`core_copy_migrations`);
	return rows.map(({ name }) => name);
}

/**
 * The latest applied migration. core-copy's applySchema records each
 * drizzle-pg migration in core_copy_migrations, in name (apply) order, so the
 * row count is a rising revision id for the publication fence.
 */
export async function readMigrationPublicationRevision(db: DbQueryClient) {
	const rows = await db
		.select({
			name: sql<string>`name`.as("name"),
			id: sql<number>`(
				SELECT count(*)::int FROM core_copy_migrations
			)`.as("id"),
		})
		.from(sql`core_copy_migrations`)
		.orderBy(sql`name DESC`)
		.limit(1);
	return rows[0] ?? null;
}

export function readD1MigrationInspection(db: DbQueryClient) {
	// Wrangler owns this table, outside the Drizzle migration models.
	const ledger = db
		.select({ name: sql<string>`name`.as("name") })
		.from(sql`tedix_drizzle_migrations`)
		.orderBy(sql`id`);
	// Keep the native result envelopes so the caller can check success as well as rows.
	return db.batch([db.run(ledger), db.run(sql`PRAGMA foreign_key_check`)]);
}
