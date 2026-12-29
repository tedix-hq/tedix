import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";

export async function readAppliedPostgresMigrations(db: DbQueryClient) {
	// Decode one Postgres row per cold start. The schema gate still checks
	// every required name, including gaps before the latest migration.
	const [row] = await db
		.select({
			names: sql<string>`coalesce(json_agg(name), '[]')::text`.as("names"),
		})
		.from(sql`core_copy_migrations`);
	return JSON.parse(row!.names) as string[];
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
