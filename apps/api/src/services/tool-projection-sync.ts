import type {
	ToolSchemaSyncInput,
	ToolSchemaSyncResult,
} from "@tedix/api-contract/contracts/tool-schema-sync";
import type { ResolvedContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import type { DbClient } from "@tedix/db/client";
import { getAppByUniqueSlug } from "@tedix/db/queries/apps";
import { upsertTool } from "@tedix/db/queries/tools/app-tools";
import {
	deleteRpcToolsByEndpoints,
	recordToolContractHashes,
} from "@tedix/db/queries/tools/schema-sync";
import type { AppTool } from "@tedix/db/schema";
import { isTransientD1ReadError } from "@tedix/db/utils/d1-retry";
import { projectSchemas } from "./tool-schema-building";
import { RETIRED_PROJECTION_ENDPOINTS } from "./tool-schema-endpoints";
import { generatedToolIdForEndpoint } from "./tool-schema-names";
import {
	asRpcEndpoint,
	buildProjectedTool,
	changedProjectionColumns,
	type ProjectionOptions,
	projectionContractHash,
	projectionContractHashForSourceHash,
	type SyncColumn,
} from "./tool-schema-projection";

/**
 * Message for a row write that failed. Rethrow retryable D1 failures and
 * Postgres transaction conflicts so the workflow can replay the batch.
 * Report other failures with the database cause first: Drizzle's
 * "Failed query: <sql>" wrapper can fill the report and hide the reason.
 */
export function failedWriteMessage(error: unknown): string {
	if (isTransientD1ReadError(error)) throw error;
	const message = error instanceof Error ? error.message : String(error);
	const cause = error instanceof Error ? error.cause : undefined;
	for (const candidate of [error, cause]) {
		if (
			candidate instanceof Error &&
			"code" in candidate &&
			(candidate.code === "40001" || candidate.code === "40P01")
		)
			throw error;
	}
	return cause instanceof Error ? `${cause.message} (${message})` : message;
}

export const TEDIX_ADMIN_APP_SLUG = "tedix";

export function pruneRetiredToolProjections(db: DbClient, appId: string) {
	return deleteRpcToolsByEndpoints(db, appId, [
		...RETIRED_PROJECTION_ENDPOINTS,
		// These APIs were removed, but their rows still advertise calls to the
		// deleted routes.
		"apps/backfillAggregateAppIds",
		"connections/readD1MigrationEvidence",
		"items/create",
		"items/delete",
		"items/deleteAll",
		"items/get",
		"items/import",
		"items/list",
		"items/search",
		"jobs/getJob",
		"jobs/listJobs",
		"mcpPayments/disableVerificationBudget",
		"mcpPayments/setVerificationBudget",
		"plugins/activate",
		"plugins/configure",
		"plugins/deactivate",
		"plugins/events/emit",
		"plugins/events/list",
		"plugins/get",
		"plugins/install",
		"plugins/list",
		"plugins/uninstall",
		"tedis/approveDevice",
		"tedis/getLogs",
		"tedis/initiateAppConnection",
		"tedis/inspectRuntimeLegacyCensus",
		"tedis/listDevices",
		"tedis/revokeDevice",
		"templates/apply",
		"templates/create",
		"templates/delete",
		"templates/export",
		"templates/get",
		"templates/list",
		"templates/update",
		"tokenExchange/revoke",
		"workItems/authorizePersonalCliRelease",
	]);
}

/**
 * The admin app is a D1 row addressed by slug; its id differs per database,
 * so callers resolve it once per operation instead of baking one in.
 */
export async function resolveTedixAdminAppId(db: DbClient): Promise<string> {
	const app = await getAppByUniqueSlug(db, TEDIX_ADMIN_APP_SLUG);
	if (!app) {
		throw new Error(
			`Tedix admin app "${TEDIX_ADMIN_APP_SLUG}" is not provisioned`,
		);
	}
	return app.id;
}

export async function runToolProjectionSync(
	db: DbClient,
	rows: AppTool[],
	endpoints: ResolvedContractEndpoint[],
	resolvedToolIds: Map<string, string>,
	options: ToolSchemaSyncInput & {
		appId: string;
		mode: "projection";
		source: "rpc";
		target: "input" | "output" | "both";
		apply: boolean;
		regenerateToolIds?: boolean;
		toolIdRenames?: Record<string, string>;
	},
): Promise<ToolSchemaSyncResult> {
	const existingByEndpoint = new Map<string, AppTool>();
	const existingByToolId = new Map<string, AppTool>();
	for (const row of rows) {
		existingByToolId.set(row.toolId, row);
		const endpoint = asRpcEndpoint(row);
		if (endpoint) existingByEndpoint.set(endpoint, row);
	}

	const onlyToolIds = options.toolIds ? new Set(options.toolIds) : null;
	const items: ToolSchemaSyncResult["items"] = [];
	let planned = 0;
	let created = 0;
	let updated = 0;
	// Projection batches never delete. This run may be a
	// single batch of a batched sync, so "rows in the DB that this run did not
	// visit" is not a stale set — it is every other batch's work. A full-set
	// diff here would delete the entire tool surface except the current batch.
	// `tool-schema-sync-batching.test.ts` fails if this becomes a mutable
	// counter that a set-difference can drive.
	const deleted = 0;
	let inSync = 0;
	let skipped = 0;
	let failed = 0;
	// In-sync rows that predate their contract hash (or carry an older one).
	// Recording it is bookkeeping, not a change: one batched write, no
	// `updated_at` bump, no list_changed.
	const contractHashes: Array<{ id: string; contractHash: string }> = [];

	for (const endpoint of endpoints) {
		const endpointPath = `${endpoint.router}/${endpoint.procPath}`;
		const resolvedToolId =
			resolvedToolIds.get(endpointPath) ?? generatedToolIdForEndpoint(endpoint);
		const existing =
			existingByEndpoint.get(endpointPath) ??
			existingByToolId.get(resolvedToolId);

		let projected: Awaited<ReturnType<typeof buildProjectedTool>>;
		try {
			const projectionOptions: ProjectionOptions = {
				toolIdOverrides: options.toolIdOverrides,
				kindOverrides: options.kindOverrides,
				widgetOverrides: options.widgetOverrides,
				resolvedToolId,
				regenerateToolIds: options.regenerateToolIds,
				toolIdRenames: options.toolIdRenames,
				schemas: projectSchemas(endpoint),
			};
			if (existing) {
				const contractHash = await projectionContractHash(
					endpoint,
					projectionOptions,
				);
				projected = await buildProjectedTool(
					options.appId,
					endpoint,
					existing,
					{ ...projectionOptions, contractHash },
				);
			} else {
				// No stored row to merge: the row this build produces is itself the
				// code-derived projection, so its schemaSourceHash is the contract
				// hash input — one build instead of two per fresh endpoint.
				projected = await buildProjectedTool(
					options.appId,
					endpoint,
					undefined,
					projectionOptions,
				);
				projected.tool.contractHash = await projectionContractHashForSourceHash(
					projected.tool.schemaSourceHash,
				);
			}
		} catch (error) {
			skipped++;
			items.push({
				toolUuid: existing?.id ?? null,
				toolId: existing?.toolId ?? resolvedToolId,
				endpoint: endpointPath,
				status: "converterUnsupported",
				changed: [],
				message: (error as Error).message,
			});
			continue;
		}

		if (projected.tool.writeCapability == null) {
			// The projection builds annotations for every endpoint, so NULL here
			// means a future code path produced an unclassified row — fail loudly
			// rather than land the UNDECLARED declaration this sync exists to stop.
			failed++;
			items.push({
				toolUuid: existing?.id ?? null,
				toolId: projected.tool.toolId,
				endpoint: endpointPath,
				status: "failed",
				changed: [],
				message: `Projection produced no declared write capability for ${endpointPath}; refusing to write an UNDECLARED row`,
			});
			continue;
		}

		if (onlyToolIds && !onlyToolIds.has(projected.tool.toolId)) continue;

		const changed = existing
			? changedProjectionColumns(existing, projected.tool)
			: ([
					"title",
					"description",
					"inputSchema",
					"outputSchema",
					"config",
					"annotations",
					"writeCapability",
					"meta",
					"authRequired",
					"visibility",
					"schemaSource",
				] satisfies SyncColumn[]);

		if (existing && changed.length === 0) {
			inSync++;
			if (existing.contractHash !== projected.tool.contractHash) {
				contractHashes.push({
					id: existing.id,
					contractHash: projected.tool.contractHash as string,
				});
			}
			items.push({
				toolUuid: existing.id,
				toolId: existing.toolId,
				endpoint: endpointPath,
				status: "inSync",
				changed: [],
			});
			continue;
		}

		planned++;
		if (options.limit !== undefined && planned > options.limit) {
			planned--;
			skipped++;
			items.push({
				toolUuid: existing?.id ?? null,
				toolId: projected.tool.toolId,
				endpoint: endpointPath,
				status: "skipped",
				changed,
				message: "Limit reached",
			});
			continue;
		}

		if (!options.apply) {
			items.push({
				toolUuid: existing?.id ?? null,
				toolId: projected.tool.toolId,
				endpoint: endpointPath,
				status: existing ? "wouldUpdate" : "wouldCreate",
				changed,
			});
			continue;
		}

		try {
			const saved = await upsertTool(db, projected.tool);
			if (existing) updated++;
			else created++;
			items.push({
				toolUuid: saved.id,
				toolId: saved.toolId,
				endpoint: endpointPath,
				status: existing ? "updated" : "created",
				changed,
			});
		} catch (error) {
			failed++;
			items.push({
				toolUuid: existing?.id ?? null,
				toolId: projected.tool.toolId,
				endpoint: endpointPath,
				status: "failed",
				changed,
				message: failedWriteMessage(error),
			});
		}
	}

	if (options.apply) await recordToolContractHashes(db, contractHashes);

	return {
		appId: options.appId,
		mode: options.mode,
		source: options.source,
		target: options.target,
		apply: options.apply,
		total: endpoints.length,
		planned,
		created,
		updated,
		deleted,
		inSync,
		skipped,
		failed,
		items,
	};
}
