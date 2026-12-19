import type {
	ToolSchemaSyncInput,
	ToolSchemaSyncResult,
} from "@tedix/api-contract/contracts/tool-schema-sync";
import { resolveContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	zodToStructuredOutputJsonSchema,
	zodToToolInputJsonSchema,
} from "@tedix/api-contract/utils/tool-json-schema";
import type { DbClient } from "@tedix/db/client";
import { deleteTool } from "@tedix/db/queries/tools/app-tools";
import {
	listToolsForSchemaSync,
	listToolsForSchemaSyncScoped,
	refreshToolSchemaProvenance,
	updateToolSchemaProjection,
} from "@tedix/db/queries/tools/schema-sync";
import type { AppTool } from "@tedix/db/schema";
import { toJsonRecord } from "@tedix/db/utils/json";
import { failedWriteMessage } from "./tool-projection-sync";
import { hasObjectProperty } from "./tool-schema-building";
import { ORG_INJECT_ROUTERS } from "./tool-schema-overrides";
import {
	asRpcEndpoint,
	type JsonObject,
	sha256,
	type SyncColumn,
	targetColumns,
} from "./tool-schema-projection";

export async function runToolSchemaRowSync(
	db: DbClient,
	options: ToolSchemaSyncInput,
	appId: string,
	mode: ToolSchemaSyncResult["mode"],
	source: ToolSchemaSyncResult["source"],
	target: NonNullable<ToolSchemaSyncInput["target"]>,
	apply: boolean,
): Promise<ToolSchemaSyncResult> {
	const pruneStale = options.pruneStale ?? true;
	const columns = targetColumns(target);
	const onlyToolIds = options.toolIds ? new Set(options.toolIds) : null;

	// Schema mode batches over stored tool ids, so the same scoping rule applies:
	// only the batch's rows are read, and every row outside the batch is
	// untouched — including by `pruneStale`, which can only delete a row it read.
	const rows = options.toolIds?.length
		? await listToolsForSchemaSyncScoped(db, appId, {
				toolIds: options.toolIds,
			})
		: await listToolsForSchemaSync(db, appId);

	const rpcTools = rows.filter((tool) => {
		if (onlyToolIds && !onlyToolIds.has(tool.toolId)) return false;
		const endpoint = asRpcEndpoint(tool);
		if (!endpoint) return false;
		if (!options.router) return true;
		return resolveContractEndpoint(endpoint)?.router === options.router;
	});

	const items: ToolSchemaSyncResult["items"] = [];
	let planned = 0;
	const created = 0;
	let updated = 0;
	let deleted = 0;
	let inSync = 0;
	let skipped = 0;
	let failed = 0;
	// Rows whose regenerated content matched the stored row but whose sync
	// bookkeeping is stale. They are reported `inSync` (nothing the sync owns
	// changed, so `updatedAt` must not move and tools/list_changed must not
	// fire) and refreshed in one batched round trip after the loop.
	const provenanceTouchIds: string[] = [];
	const provenanceCertify: Array<{
		id: string;
		schemaSourceRef: string;
		schemaSourceHash: string;
	}> = [];
	const provenanceItems: ToolSchemaSyncResult["items"] = [];

	for (const tool of rpcTools) {
		const endpoint = asRpcEndpoint(tool);
		if (!endpoint) continue;

		const lookup = resolveContractEndpoint(endpoint);
		if (!lookup) {
			if (!pruneStale) {
				skipped++;
				items.push({
					toolUuid: tool.id,
					toolId: tool.toolId,
					endpoint,
					status: "noContract",
					changed: [],
					message: "No matching oRPC contract endpoint",
				});
				continue;
			}

			planned++;
			if (options.limit !== undefined && planned > options.limit) {
				planned--;
				skipped++;
				items.push({
					toolUuid: tool.id,
					toolId: tool.toolId,
					endpoint,
					status: "skipped",
					changed: [],
					message: "Limit reached",
				});
				continue;
			}

			if (!apply) {
				items.push({
					toolUuid: tool.id,
					toolId: tool.toolId,
					endpoint,
					status: "wouldDelete",
					changed: [],
					message: "No matching oRPC contract endpoint",
				});
				continue;
			}

			try {
				await deleteTool(db, tool.id);
				deleted++;
				items.push({
					toolUuid: tool.id,
					toolId: tool.toolId,
					endpoint,
					status: "deleted",
					changed: [],
					message: "No matching oRPC contract endpoint",
				});
			} catch (error) {
				failed++;
				items.push({
					toolUuid: tool.id,
					toolId: tool.toolId,
					endpoint,
					status: "failed",
					changed: [],
					message: failedWriteMessage(error),
				});
			}
			continue;
		}
		const patch: Partial<Pick<AppTool, "inputSchema" | "outputSchema">> = {};
		let nextInputSchema: AppTool["inputSchema"] | null = null;
		const changed: SyncColumn[] = [];
		const conversionFailures: string[] = [];

		for (const column of columns) {
			const zodSchema =
				column === "inputSchema" ? lookup.inputSchema : lookup.outputSchema;
			if (column === "outputSchema" && !zodSchema) continue;

			let nextSchema: AppTool["inputSchema"] | AppTool["outputSchema"];
			try {
				nextSchema =
					column === "inputSchema"
						? zodToToolInputJsonSchema(zodSchema)
						: zodToStructuredOutputJsonSchema(zodSchema);
			} catch (error) {
				conversionFailures.push(`${column}: ${(error as Error).message}`);
				continue;
			}
			if (!nextSchema) continue;
			if (column === "inputSchema") {
				nextInputSchema = nextSchema as AppTool["inputSchema"];
			}

			const currentSchema = tool[column];
			if (stableStringify(currentSchema) !== stableStringify(nextSchema)) {
				if (column === "inputSchema") {
					patch.inputSchema = nextSchema as AppTool["inputSchema"];
				} else {
					patch.outputSchema = nextSchema as AppTool["outputSchema"];
				}
				changed.push(column);
			}
		}
		// Never certify stale provenance using a schema we could not regenerate.
		if (conversionFailures.length > 0) {
			skipped++;
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "converterUnsupported",
				changed: [],
				message: conversionFailures.join("; "),
			});
			continue;
		}

		const currentConfig = (tool.config ?? {}) as JsonObject;
		const nextConfig = { ...currentConfig };
		const effectiveInputSchema = nextInputSchema ?? tool.inputSchema;
		if (
			hasObjectProperty(effectiveInputSchema, "tediId") &&
			nextConfig.allowExplicitTediId !== true
		) {
			nextConfig.allowExplicitTediId = true;
		}
		if (
			hasObjectProperty(effectiveInputSchema, "appId") &&
			nextConfig.allowExplicitAppId !== true
		) {
			nextConfig.allowExplicitAppId = true;
		}
		// Inject the caller's org for caller-org-scoped sub-collection routes (e.g.
		// `members` → `/{organizationId}/members`) so forwarded MCP users don't
		// pass/spoof their own org UUID. Gated on an explicit router allowlist
		// (NOT a path heuristic) so platform-admin cross-org procs like
		// organizations.cancel (also `/{organizationId}/...`) is never
		// auto-rescoped. The path check still excludes non-org routes in an
		// allowlisted router (e.g. members.acceptInvitation).
		if (
			ORG_INJECT_ROUTERS.has(lookup.router) &&
			lookup.route?.path?.includes("{organizationId}/") &&
			nextConfig.injectOrganizationId !== true
		) {
			nextConfig.injectOrganizationId = true;
		}
		if (stableStringify(currentConfig) !== stableStringify(nextConfig)) {
			changed.push("config");
		}

		// Configuration-only updates (including nativeDirect) advance updatedAt.
		// Revalidate the actual projection rather than calling an unchanged JSON
		// schema fresh while its provenance still describes the previous config.
		const schemaSourceHash = await sha256({
			endpoint,
			inputSchema: patch.inputSchema ?? tool.inputSchema,
			outputSchema: patch.outputSchema ?? tool.outputSchema,
			config: changed.includes("config") ? nextConfig : currentConfig,
		});
		const syncedAt = Date.parse(tool.schemaSyncedAt ?? "");
		const updatedAt = Date.parse(tool.updatedAt ?? "");
		const provenanceMatches =
			tool.schemaDialect === "json-schema-2020-12" &&
			tool.schemaSource === "orpc" &&
			tool.schemaSourceRef === endpoint &&
			tool.schemaSourceHash === schemaSourceHash;
		const provenanceStale =
			!provenanceMatches ||
			!Number.isFinite(syncedAt) ||
			!Number.isFinite(updatedAt) ||
			updatedAt > syncedAt;
		if (provenanceStale) changed.push("schemaSource");

		if (changed.length === 0) {
			inSync++;
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "inSync",
				changed: [],
			});
			continue;
		}

		if (changed.length === 1 && provenanceStale) {
			// Bookkeeping only: the schemas and config regenerated identically, so
			// the row is in sync. Rewriting it in full (and bumping updatedAt) is
			// what made every post-deploy reconcile rewrite the whole surface.
			inSync++;
			const item: ToolSchemaSyncResult["items"][number] = {
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "inSync",
				changed,
			};
			items.push(item);
			if (apply) {
				if (provenanceMatches) provenanceTouchIds.push(tool.id);
				else {
					provenanceCertify.push({
						id: tool.id,
						schemaSourceRef: endpoint,
						schemaSourceHash,
					});
				}
				provenanceItems.push(item);
			}
			continue;
		}

		planned++;
		if (options.limit !== undefined && planned > options.limit) {
			planned--;
			skipped++;
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "skipped",
				changed,
				message: "Limit reached",
			});
			continue;
		}

		if (!apply) {
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "wouldUpdate",
				changed,
			});
			continue;
		}

		try {
			const now = new Date().toISOString();
			await updateToolSchemaProjection(db, {
				toolId: tool.id,
				patch: { ...patch, schemaSourceRef: endpoint },
				config: changed.includes("config")
					? toJsonRecord(nextConfig)
					: undefined,
				schemaSourceHash,
				now,
			});

			updated++;
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "updated",
				changed,
			});
		} catch (error) {
			failed++;
			items.push({
				toolUuid: tool.id,
				toolId: tool.toolId,
				endpoint,
				status: "failed",
				changed,
				message: failedWriteMessage(error),
			});
		}
	}

	if (provenanceItems.length > 0) {
		try {
			await refreshToolSchemaProvenance(db, {
				touchIds: provenanceTouchIds,
				certify: provenanceCertify,
				now: new Date().toISOString(),
			});
		} catch (error) {
			const message = failedWriteMessage(error);
			for (const item of provenanceItems) {
				item.status = "failed";
				item.message = message;
			}
			inSync -= provenanceItems.length;
			failed += provenanceItems.length;
		}
	}

	const result: ToolSchemaSyncResult = {
		appId,
		mode,
		source,
		target,
		apply,
		total: rpcTools.length,
		planned,
		created,
		updated,
		deleted,
		inSync,
		skipped,
		failed,
		items,
	};
	return result;
}
