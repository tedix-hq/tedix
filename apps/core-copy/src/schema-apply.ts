import type { PgQuery } from "../../../scripts/db/core-copy-types.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";
import { RolloutError } from "../../../scripts/db/pg-migrations/errors.ts";
import {
	applyMigrations,
	type ApplyMigrationsOptions,
} from "../../../scripts/db/pg-migrations/runner.ts";
import {
	applySchemaScoped,
	type RolloutOptions,
} from "../../../scripts/db/pg-migrations/scoped.ts";
import type { ReviewedAdditiveMigration } from "../../../scripts/db/pg-migrations/statements.ts";
import { DEFERRED_BUNDLED_MIGRATIONS } from "./schema-rollout.ts";
import { REVIEWED_ADDITIVE_MIGRATIONS } from "./schema-reviewed-migrations.ts";

/**
 * Ship's schema step (POST /schema) and the self-host install: applies
 * packages/db/drizzle-pg migrations through the Postgres migration runner in
 * scripts/db/pg-migrations with this release's manifest, deferred registry
 * and reviewed additive registry.
 *
 * Without `only`, runner.ts applies pending migrations in name order, each
 * atomically with its digest-bearing ledger row (step by step for
 * CONCURRENTLY files), and refuses while a deferred migration is pending
 * unless `allowDeferred`, `deferredOnly` or `regularOnly` says otherwise.
 * With `only`, scoped.ts takes the guarded additive route: only reviewed
 * migrations pinned by SHA-256, catalog-validated on apply and replay.
 * Both serialize on the same Hyperdrive-compatible Postgres lease.
 */
export async function applySchema(
	query: PgQuery,
	options: {
		only?: string[];
		allowDeferred?: string[];
		/** Apply exactly these deferred migrations; other deferred ones stay pending. */
		deferredOnly?: string[];
		/**
		 * Apply every pending migration that is not deferred and leave deferred
		 * ones pending; never executes a deferred migration.
		 */
		regularOnly?: boolean;
		/** Test seam: the certified migration manifest. */
		migrations?: readonly { name: string; sql: string }[];
		/** Test seam: the reviewed additive registry. */
		reviewedMigrations?: Readonly<Record<string, ReviewedAdditiveMigration>>;
		/** Test seam: interrupt an ordinary run at a named point. */
		fault?: ApplyMigrationsOptions["fault"];
	} & RolloutOptions = {},
) {
	const modes = [
		options.only,
		options.allowDeferred,
		options.deferredOnly,
		options.regularOnly ? true : undefined,
	];
	if (modes.filter((value) => value !== undefined).length > 1) {
		throw new RolloutError(
			'"only", "allowDeferred", "deferredOnly" and "regularOnly" cannot be combined',
			400,
		);
	}
	const migrations = options.migrations ?? CORE_COPY_MIGRATIONS;
	if (options.only !== undefined)
		return applySchemaScoped(query, options.only, {
			...options,
			migrations,
			reviewedMigrations:
				options.reviewedMigrations ?? REVIEWED_ADDITIVE_MIGRATIONS,
		});
	return applyMigrations(query, {
		migrations,
		deferred: DEFERRED_BUNDLED_MIGRATIONS,
		allowDeferred: options.allowDeferred,
		deferredOnly: options.deferredOnly,
		regularOnly: options.regularOnly,
		leaseTtlMs: options.leaseTtlMs,
		fault: options.fault,
	});
}
