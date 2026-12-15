import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { REQUIRED_CORE_MIGRATIONS } from "./core-schema-migrations.generated";

export const latestRequiredCoreMigration = REQUIRED_CORE_MIGRATIONS.at(-1)!;

type SchemaIssue = {
	error: "schema_behind" | "schema_check_failed";
	migration: string;
	message: string;
};

// Keep both outcomes for the isolate's lifetime. Applying a missing migration
// after deployment requires a fresh isolate to observe the new ledger.
let schemaCheck: Promise<SchemaIssue | null> | SchemaIssue | null | undefined;

export async function postgresSchemaIssue(
	env: CoreStoreEnv,
	ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<SchemaIssue | null> {
	if (env.CORE_STORE !== "postgres") return null;
	if (schemaCheck === undefined) {
		schemaCheck = checkSchema(env).then((issue) => (schemaCheck = issue));
		// Keep the first request's I/O context alive if its caller disconnects
		// while other requests are waiting for the same check.
		ctx.waitUntil(schemaCheck);
	}
	return schemaCheck;
}

// Run inside the request's `withCoreStore` scope, the ledger read uses that
// scope's connection, so a new isolate opens one Postgres connection, not two.
async function checkSchema(env: CoreStoreEnv): Promise<SchemaIssue | null> {
	const startedAt = Date.now();
	try {
		const [{ coreQueryDb, withCoreStore }, { readAppliedPostgresMigrations }] =
			await Promise.all([
				import("@tedix/db/core-store/scope"),
				import("@tedix/db/queries/migration-inspection"),
			]);
		const applied = new Set(
			await withCoreStore(env, () =>
				readAppliedPostgresMigrations(coreQueryDb(env)),
			),
		);
		const missing = REQUIRED_CORE_MIGRATIONS.findLast(
			(name) => !applied.has(name),
		);
		if (missing) return logSchemaIssue("schema_behind", missing);
		console.info({
			event: "core_schema_checked",
			migration: latestRequiredCoreMigration,
			checkMs: Date.now() - startedAt,
		});
		return null;
	} catch (error) {
		// PostgreSQL's undefined_table error means the ledger itself is absent.
		const cause = error instanceof Error ? (error.cause ?? error) : error;
		const missingLedger =
			cause &&
			typeof cause === "object" &&
			"code" in cause &&
			cause.code === "42P01";
		return logSchemaIssue(
			missingLedger ? "schema_behind" : "schema_check_failed",
			latestRequiredCoreMigration,
		);
	}
}

function logSchemaIssue(
	error: SchemaIssue["error"],
	migration: string,
): SchemaIssue {
	const message = `${error}: ${migration}`;
	console.error({ event: error, migration, message });
	return { error, migration, message };
}
