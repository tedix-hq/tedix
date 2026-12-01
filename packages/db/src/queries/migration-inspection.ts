import { sql } from "drizzle-orm";
import { coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";

export async function readAppliedPostgresMigrations(db: DbQueryClient) {
	const rows = await db
		.select({ name: sql<string>`name`.as("name") })
		.from(sql`core_copy_migrations`);
	return rows.map(({ name }) => name);
}

export async function readMigrationPublicationRevision(db: DbQueryClient) {
	if (coreStore(db) === "postgres") {
		// core-copy's applySchema records every applied drizzle-pg migration in
		// core_copy_migrations, in name (apply) order. The row count stands in
		// for D1's ledger id so the publication fence compares the same
		// {id, name} revision shape on either store.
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
	// Wrangler owns this table, outside the Drizzle migration models.
	const rows = await db
		.select({
			id: sql<number>`id`.as("id"),
			name: sql<string>`name`.as("name"),
		})
		.from(sql`tedix_drizzle_migrations`)
		.orderBy(sql`id DESC`)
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
