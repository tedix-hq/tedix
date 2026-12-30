import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { isPostgresDisconnect } from "@tedix/db/utils/query-failure";
import { REQUIRED_CORE_MIGRATIONS } from "./core-schema-migrations.generated";
import { safeExceptionTopology } from "./lib/safe-log-metadata";

export const latestRequiredCoreMigration = REQUIRED_CORE_MIGRATIONS.at(-1)!;

type SchemaIssue = {
	error: "schema_behind" | "schema_check_failed" | "schema_check_unavailable";
	migration: string;
	message: string;
};

// Cache definitive results for the isolate's lifetime. A failed read leaves
// the schema unknown, so the next request checks again.
let schemaCheck: Promise<SchemaIssue | null> | SchemaIssue | null | undefined;

export function schemaCheckPending(): boolean {
	return schemaCheck instanceof Promise;
}

export async function postgresSchemaIssue(
	env: CoreStoreEnv,
	ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<SchemaIssue | null> {
	if (schemaCheck === undefined) {
		schemaCheck = checkSchema(env, ctx).then((issue) => {
			schemaCheck =
				issue === null || issue.error === "schema_behind" ? issue : undefined;
			return issue;
		});
		// Keep the first request's I/O context alive if its caller disconnects
		// while other requests are waiting for the same check.
		ctx.waitUntil(schemaCheck);
	}
	return schemaCheck;
}

// New isolates start every few seconds. A colo-local record that the latest
// required migration was applied lets them skip the ledger read. Applied
// migrations are never removed, so only a passing check is recorded; a ledger
// that is behind is read again by every isolate and keeps refusing requests.
const SCHEMA_OK_TTL_SECONDS = 7 * 24 * 60 * 60;
// A slow colo cache must not queue the authoritative ledger read behind it.
const SCHEMA_CACHE_BUDGET_MS = 100;

function schemaOkCache() {
	if (typeof caches === "undefined" || !caches.default) return undefined;
	return {
		cache: caches.default,
		key: new Request(
			`https://core-schema.invalid/applied/${encodeURIComponent(latestRequiredCoreMigration)}`,
		),
	};
}

async function cachedSchemaOk(
	record: ReturnType<typeof schemaOkCache>,
): Promise<boolean> {
	if (!record) return false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			record.cache.match(record.key).then((hit) => hit !== undefined),
			new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), SCHEMA_CACHE_BUDGET_MS);
			}),
		]);
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

// Reuse the request's connection when present. A standalone wake only
// needs a query builder on a cache miss, never the relational schema.
async function checkSchema(
	env: CoreStoreEnv,
	ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<SchemaIssue | null> {
	const startedAt = Date.now();
	const record = schemaOkCache();
	if (await cachedSchemaOk(record)) {
		console.info({
			event: "core_schema_checked",
			migration: latestRequiredCoreMigration,
			source: "cache",
			checkMs: Date.now() - startedAt,
		});
		return null;
	}
	try {
		const [{ coreQueryDb, withCoreStore }, { readAppliedPostgresMigrations }] =
			await Promise.all([
				import("@tedix/db/core-store/scope"),
				import("@tedix/db/queries/migration-inspection"),
			]);
		// The pool already resends this SELECT once on a new connection.
		const applied = new Set(
			await withCoreStore(
				env,
				() => readAppliedPostgresMigrations(coreQueryDb(env)),
				(promise) => ctx.waitUntil(promise),
				0,
				"core schema check",
				false,
				undefined,
				undefined,
				false,
			),
		);
		const missing = REQUIRED_CORE_MIGRATIONS.findLast(
			(name) => !applied.has(name),
		);
		if (missing) return logSchemaIssue("schema_behind", missing);
		if (record)
			ctx.waitUntil(
				record.cache
					.put(
						record.key,
						new Response("ok", {
							headers: {
								"Cache-Control": `public, max-age=${SCHEMA_OK_TTL_SECONDS}`,
							},
						}),
					)
					.catch(() => undefined),
			);
		console.info({
			event: "core_schema_checked",
			migration: latestRequiredCoreMigration,
			source: "ledger",
			checkMs: Date.now() - startedAt,
		});
		return null;
	} catch (error) {
		const exception = safeExceptionTopology(error);
		// PostgreSQL's undefined_table error means the ledger itself is absent.
		const cause = error instanceof Error ? (error.cause ?? error) : error;
		const missingLedger =
			cause &&
			typeof cause === "object" &&
			"code" in cause &&
			cause.code === "42P01";
		if (missingLedger)
			return logSchemaIssue(
				"schema_behind",
				latestRequiredCoreMigration,
				exception,
			);
		return logSchemaIssue(
			isPostgresDisconnect(error)
				? "schema_check_unavailable"
				: "schema_check_failed",
			latestRequiredCoreMigration,
			exception,
		);
	}
}

function logSchemaIssue(
	error: SchemaIssue["error"],
	migration: string,
	exception?: ReturnType<typeof safeExceptionTopology>,
): SchemaIssue {
	const message = `${error}: ${migration}`;
	console.error({ event: error, migration, message, exception });
	return { error, migration, message };
}
