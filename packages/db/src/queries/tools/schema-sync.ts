import { and, asc, eq, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { anyIds, jsonRead } from "../../core-store/dialect";
import type { AppTool } from "../../schema/tools";
import { appTools as schemaAppTools } from "../../schema/tools";
import { batchNonEmpty } from "../../utils/batch";

/** Tool inventory ordered by its stable public identifier for schema sync. */
export async function listToolsForSchemaSync(
	db: DbClient,
	appId: string,
): Promise<AppTool[]> {
	const appTools = coreTable(db, schemaAppTools);
	return db
		.select()
		.from(appTools)
		.where(eq(appTools.appId, appId))
		.orderBy(asc(appTools.toolId));
}

/**
 * Logical tool ids for an app, ordered by the same stable key as
 * `listToolsForSchemaSync`. This is the cheap enumeration a batched schema-mode
 * sync plans over: one text column per row instead of the whole `app_tools`
 * payload (input/output schema + config JSON is ~3 MB on the Tedix admin app,
 * which is exactly what has to stay out of a batched Worker invocation).
 */
export async function listToolIdsForSchemaSync(
	db: DbClient,
	appId: string,
): Promise<string[]> {
	const appTools = coreTable(db, schemaAppTools);
	const rows = await db
		.select({ toolId: appTools.toolId })
		.from(appTools)
		.where(eq(appTools.appId, appId))
		.orderBy(asc(appTools.toolId));
	return rows.map((row) => row.toolId);
}

/**
 * Batch-scoped variant of `listToolsForSchemaSync`.
 *
 * A batched sync must not re-read every `app_tools` row per batch. The sync
 * service only ever looks an existing row up by two keys — `config.endpoint`
 * (the projected oRPC endpoint path) and `tool_id` — so scoping the read to
 * exactly those two key sets returns the same rows the unscoped read would have
 * matched, and nothing else.
 *
 * Both key lists bind one set each, avoiding parameter limits and read fan-outs.
 */
export async function listToolsForSchemaSyncScoped(
	db: DbClient,
	appId: string,
	scope: { toolIds?: string[]; endpoints?: string[] },
): Promise<AppTool[]> {
	const appTools = coreTable(db, schemaAppTools);
	const toolIds = [...new Set((scope.toolIds ?? []).filter(Boolean))];
	const endpoints = [...new Set((scope.endpoints ?? []).filter(Boolean))];
	if (toolIds.length === 0 && endpoints.length === 0) return [];

	return db
		.select()
		.from(appTools)
		.where(
			and(
				eq(appTools.appId, appId),
				or(
					anyIds(db, appTools.toolId, toolIds),
					anyIds(db, jsonRead(db, appTools.config, ["endpoint"]), endpoints),
				),
			),
		)
		.orderBy(asc(appTools.toolId));
}

export async function deleteRpcToolsByEndpoints(
	db: DbClient,
	appId: string,
	endpoints: readonly string[],
): Promise<number> {
	const appTools = coreTable(db, schemaAppTools);
	const deleted = await db
		.delete(appTools)
		.where(
			and(
				eq(appTools.appId, appId),
				eq(jsonRead(db, appTools.config, ["transport"]), "rpc"),
				anyIds(db, jsonRead(db, appTools.config, ["endpoint"]), endpoints),
			),
		)
		.returning({ id: appTools.id });
	return deleted.length;
}

export async function updateToolSchemaProjection(
	db: DbClient,
	input: {
		toolId: string;
		patch: Partial<AppTool>;
		config?: AppTool["config"];
		schemaSourceHash: string;
		now: string;
	},
): Promise<void> {
	const appTools = coreTable(db, schemaAppTools);
	await db
		.update(appTools)
		.set({
			...input.patch,
			...(input.config === undefined ? {} : { config: input.config }),
			schemaDialect: "json-schema-2020-12",
			schemaSource: "orpc",
			schemaSourceHash: input.schemaSourceHash,
			schemaSyncedAt: input.now,
			updatedAt: input.now,
		})
		.where(eq(appTools.id, input.toolId));
}

/**
 * Provenance-only refresh for rows whose regenerated schema and config matched
 * what is stored. Nothing the sync owns changed, so `updated_at` stays put —
 * only the sync bookkeeping moves:
 *
 * - `touchIds`: provenance columns already match; only `schema_synced_at`
 *   advances, in one set-based `UPDATE`.
 * - `certify`: provenance columns drifted (hash, ref, dialect, source); each
 *   row is re-certified in place with its own hash.
 *
 * Everything lands in a single `db.batch()` round trip.
 */
export async function refreshToolSchemaProvenance(
	db: DbClient,
	input: {
		touchIds: string[];
		certify: Array<{
			id: string;
			schemaSourceRef: string;
			schemaSourceHash: string;
		}>;
		now: string;
	},
): Promise<void> {
	const appTools = coreTable(db, schemaAppTools);
	const touchIds = [...new Set(input.touchIds)];
	const queries = [
		...(touchIds.length
			? [
					db
						.update(appTools)
						.set({ schemaSyncedAt: input.now })
						.where(anyIds(db, appTools.id, touchIds)),
				]
			: []),
		...input.certify.map((row) =>
			db
				.update(appTools)
				.set({
					schemaDialect: "json-schema-2020-12",
					schemaSource: "orpc",
					schemaSourceRef: row.schemaSourceRef,
					schemaSourceHash: row.schemaSourceHash,
					schemaSyncedAt: input.now,
				})
				.where(eq(appTools.id, row.id)),
		),
	];
	if (queries.length === 0) return;
	await db.batch(batchNonEmpty(queries));
}

export interface ToolContractHashResult {
	toolId: string;
	transport: string | null;
	endpoint: string | null;
	contractHash: string | null;
}

/**
 * The lookup keys and stored contract hash of every row on an app, without the
 * schema/config JSON. This is what an incremental projection plan compares the
 * deployed contract against, so it reads only the two keys the projection
 * matches rows by (`config.endpoint` for rpc rows, and `tool_id`).
 */
export async function listToolContractHashesForSchemaSync(
	db: DbClient,
	appId: string,
): Promise<ToolContractHashResult[]> {
	const appTools = coreTable(db, schemaAppTools);
	return db
		.select({
			toolId: appTools.toolId,
			transport: sql<
				string | null
			>`${jsonRead(db, appTools.config, ["transport"])}`,
			endpoint: sql<
				string | null
			>`${jsonRead(db, appTools.config, ["endpoint"])}`,
			contractHash: appTools.contractHash,
		})
		.from(appTools)
		.where(eq(appTools.appId, appId))
		.orderBy(asc(appTools.toolId));
}

/**
 * Record the contract hash on rows the projection found already in sync.
 * Nothing user-visible changed, so `updated_at` stays put. One `db.batch()`
 * round trip.
 */
export async function recordToolContractHashes(
	db: DbClient,
	rows: Array<{ id: string; contractHash: string }>,
): Promise<void> {
	const appTools = coreTable(db, schemaAppTools);
	if (rows.length === 0) return;
	await db.batch(
		batchNonEmpty(
			rows.map((row) =>
				db
					.update(appTools)
					.set({ contractHash: row.contractHash })
					.where(eq(appTools.id, row.id)),
			),
		),
	);
}
