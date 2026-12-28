import type { PgQuery } from "../../../scripts/db/core-copy-types.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";
import {
	applyMigrations,
	type ApplyMigrationsOptions,
} from "../../../scripts/db/pg-migrations/runner.ts";
import { DEFERRED_BUNDLED_MIGRATIONS } from "./schema-rollout.ts";

/**
 * Ship's schema step (POST /schema) and the local install: applies
 * packages/db/drizzle-pg migrations through the Postgres migration runner in
 * scripts/db/pg-migrations with this release's manifest and deferred registry.
 *
 * The runner applies pending migrations in name order, each atomically with its
 * digest-bearing ledger row (step by step for CONCURRENTLY files), and refuses
 * while a deferred migration is pending unless `allowDeferred`, `deferredOnly`
 * or `regularOnly` says otherwise.
 */
export function applySchema(
	query: PgQuery,
	{
		migrations = CORE_COPY_MIGRATIONS,
		...options
	}: Partial<Omit<ApplyMigrationsOptions, "deferred">> = {},
) {
	return applyMigrations(query, {
		...options,
		migrations,
		deferred: DEFERRED_BUNDLED_MIGRATIONS,
	});
}
