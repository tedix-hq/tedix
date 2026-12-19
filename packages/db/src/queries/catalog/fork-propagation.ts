import { toolClassDeclarationGap } from "@tedix/api-contract/utils/tool-declared-class";
import { eq, inArray } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { apps as schemaApps } from "../../schema/apps";
import { appTools as schemaAppTools } from "../../schema/tools";
import { coreTable } from "../../core-store/client";
import { chunkForBoundParams, batchNonEmpty } from "../../utils/batch";
import { CatalogProxyAppToolMutationError } from "./tool-source-policy";
import type { DbClient as Database } from "../../client";
import { hasAggregateAppOverlay } from "./app-mcp-config";
import { buildForkToolConfig, getForkAuthScopes } from "./fork-tool-config";
import { diffForkTool } from "./fork-tool-diff";

export interface PropagateToolsOptions {
	sourceAppId: string;
	appIds: string[];
	applyTypes?: (
		| "schema_changed"
		| "description_changed"
		| "metadata_changed"
		| "new_tool"
		| "removed_tool"
	)[];
	preserveFields?: string[]; // dot-notation config paths to preserve on target
	dryRun: boolean;
}

export interface PropagateToolsResultItem {
	targetAppId: string;
	targetAppName: string;
	toolName: string;
	action:
		| "created"
		| "updated_schema"
		| "updated_description"
		| "updated_metadata"
		| "skipped"
		| "would_create"
		| "would_update";
	reason?: string;
}

/**
 * Propagate tool definitions from a reference (source) app to one or more target apps.
 *
 * Matches tools between source and target by `tool_id` (the string identifier).
 * Supports dry-run preview, selective drift types, and config field preservation.
 */
export async function propagateTools(
	db: Database,
	options: PropagateToolsOptions,
): Promise<{
	sourceAppId: string;
	sourceAppName: string;
	dryRun: boolean;
	results: PropagateToolsResultItem[];
	summary: string;
}> {
	const { sourceAppId, appIds, applyTypes, preserveFields, dryRun } = options;
	const targetAppIds = new Set(appIds);

	// Default apply types if not specified
	const typesToApply = new Set(
		applyTypes ?? [
			"schema_changed",
			"description_changed",
			"metadata_changed",
			"new_tool",
			"removed_tool",
		],
	);
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);

	// 1. Get source app
	const sourceAppRows = await db
		.select()
		.from(apps)
		.where(eq(apps.id, sourceAppId))
		.limit(1);
	const sourceApp = sourceAppRows[0];
	if (!sourceApp) {
		throw new Error(`Source app not found: ${sourceAppId}`);
	}

	// 2. Get source tools
	const sourceTools = await db
		.select()
		.from(appTools)
		.where(eq(appTools.appId, sourceAppId));
	if (typesToApply.has("new_tool") || typesToApply.has("metadata_changed")) {
		for (const sourceTool of sourceTools) {
			const gap = toolClassDeclarationGap(sourceTool);
			if (gap) throw new Error(`Tool ${sourceTool.toolId} ${gap}.`);
		}
	}
	const sourceToolsByToolId = new Map(sourceTools.map((t) => [t.toolId, t]));

	// 3. Get all target apps and their tools (eliminates N+1 per-target
	// queries). The id lists are chunked: D1 caps bound parameters at 100 per
	// statement.
	const targetApps: (typeof apps.$inferSelect)[] = [];
	const allTargetTools: (typeof appTools.$inferSelect)[] = [];
	for (const chunk of chunkForBoundParams([...targetAppIds], 50)) {
		const [chunkApps, chunkTools] = await Promise.all([
			db.select().from(apps).where(inArray(apps.id, chunk)),
			db.select().from(appTools).where(inArray(appTools.appId, chunk)),
		]);
		targetApps.push(...chunkApps);
		allTargetTools.push(...chunkTools);
	}
	const targetAppsById = new Map(targetApps.map((a) => [a.id, a]));
	const proxyTargets = targetApps.filter(hasAggregateAppOverlay);
	if (proxyTargets.length > 0) {
		const labels = proxyTargets
			.map((app) => `${app.name} (${app.id})`)
			.join(", ");
		throw new CatalogProxyAppToolMutationError(
			`Refusing to propagate copied tool rows into proxy app(s): ${labels}. ` +
				`Proxy apps must keep zero app_tools rows and inherit tools through mcpConfig.aggregateApps. ` +
				`Propagate only to explicit custom forks without aggregateApps.`,
		);
	}

	// Group target tools by appId
	const targetToolsByAppId = new Map<string, typeof allTargetTools>();
	for (const tool of allTargetTools) {
		const existing = targetToolsByAppId.get(tool.appId);
		if (existing) {
			existing.push(tool);
		} else {
			targetToolsByAppId.set(tool.appId, [tool]);
		}
	}

	const results: PropagateToolsResultItem[] = [];
	const writes: BatchItem<"sqlite">[] = [];

	// 4. Process each target app
	for (const targetAppId of targetAppIds) {
		const targetApp = targetAppsById.get(targetAppId);
		if (!targetApp) {
			results.push({
				targetAppId,
				targetAppName: "unknown",
				toolName: "*",
				action: "skipped",
				reason: `Target app not found: ${targetAppId}`,
			});
			continue;
		}

		const targetTools = targetToolsByAppId.get(targetAppId) ?? [];
		const targetToolsByToolId = new Map(targetTools.map((t) => [t.toolId, t]));

		const defaultTargetAuthScopes = getForkAuthScopes(targetTools);

		// Check each source tool against target
		for (const [sourceToolId, sourceTool] of sourceToolsByToolId) {
			const targetTool = targetToolsByToolId.get(sourceToolId);

			if (!targetTool) {
				// New tool — exists in source but not in target
				if (!typesToApply.has("new_tool")) {
					results.push({
						targetAppId,
						targetAppName: targetApp.name,
						toolName: sourceToolId,
						action: "skipped",
						reason: "new_tool not in applyTypes",
					});
					continue;
				}

				if (dryRun) {
					results.push({
						targetAppId,
						targetAppName: targetApp.name,
						toolName: sourceToolId,
						action: "would_create",
						reason: "New tool from source",
					});
				} else {
					const config = buildForkToolConfig(
						sourceTool.config,
						targetTools,
						defaultTargetAuthScopes,
						preserveFields,
					);

					const newId = crypto.randomUUID();
					const now = new Date().toISOString();
					writes.push(
						db.insert(appTools).values({
							id: newId,
							appId: targetAppId,
							toolTypeId: sourceTool.toolTypeId,
							toolId: sourceTool.toolId,
							title: sourceTool.title,
							description: sourceTool.description,
							inputSchema: sourceTool.inputSchema,
							outputSchema: sourceTool.outputSchema,
							config,
							icons: sourceTool.icons,
							executionTaskSupport: sourceTool.executionTaskSupport,
							annotations: sourceTool.annotations,
							writeCapability: sourceTool.writeCapability,
							meta: sourceTool.meta,
							invocationStatus: sourceTool.invocationStatus,
							fileParams: sourceTool.fileParams,
							schemaDialect: sourceTool.schemaDialect,
							schemaSource: sourceTool.schemaSource,
							schemaSourceRef: sourceTool.schemaSourceRef,
							schemaSourceHash: sourceTool.schemaSourceHash,
							schemaSyncedAt: sourceTool.schemaSyncedAt,
							enabled: sourceTool.enabled,
							sortOrder: sourceTool.sortOrder,
							adapterScope: sourceTool.adapterScope,
							resultStrategy: sourceTool.resultStrategy,
							outputTemplate: sourceTool.outputTemplate,
							widgetRoute: sourceTool.widgetRoute,
							widgetKey: sourceTool.widgetKey,
							visibility: sourceTool.visibility,
							authRequired: sourceTool.authRequired,
							createdAt: now,
							updatedAt: now,
						}),
					);

					results.push({
						targetAppId,
						targetAppName: targetApp.name,
						toolName: sourceToolId,
						action: "created",
					});
				}
				continue;
			}

			const {
				schemaChanged,
				provenanceChanged,
				descriptionChanged,
				metadataChanged,
			} = diffForkTool(sourceTool, targetTool);

			if (schemaChanged && typesToApply.has("schema_changed")) {
				if (dryRun) {
					results.push({
						targetAppId,
						targetAppName: targetApp.name,
						toolName: sourceToolId,
						action: "would_update",
						reason: provenanceChanged
							? "Schema provenance differs from source"
							: "Schema differs from source",
					});
				} else {
					writes.push(
						db
							.update(appTools)
							.set({
								inputSchema: sourceTool.inputSchema,
								outputSchema: sourceTool.outputSchema,
								schemaDialect: sourceTool.schemaDialect,
								schemaSource: sourceTool.schemaSource,
								schemaSourceRef: sourceTool.schemaSourceRef,
								schemaSourceHash: sourceTool.schemaSourceHash,
								schemaSyncedAt: sourceTool.schemaSyncedAt,
								updatedAt: new Date().toISOString(),
							})
							.where(eq(appTools.id, targetTool.id)),
					);

					results.push({
						targetAppId,
						targetAppName: targetApp.name,
						toolName: sourceToolId,
						action: "updated_schema",
					});
				}
			}

			if (descriptionChanged && typesToApply.has("description_changed")) {
				if (dryRun) {
					results.push({
						targetAppId,
						targetAppName: targetApp.name,
						toolName: sourceToolId,
						action: "would_update",
						reason: "Description differs from source",
					});
				} else {
					writes.push(
						db
							.update(appTools)
							.set({
								description: sourceTool.description,
								updatedAt: new Date().toISOString(),
							})
							.where(eq(appTools.id, targetTool.id)),
					);

					results.push({
						targetAppId,
						targetAppName: targetApp.name,
						toolName: sourceToolId,
						action: "updated_description",
					});
				}
			}

			if (metadataChanged && typesToApply.has("metadata_changed")) {
				if (dryRun) {
					results.push({
						targetAppId,
						targetAppName: targetApp.name,
						toolName: sourceToolId,
						action: "would_update",
						reason: "MCP metadata differs from source",
					});
				} else {
					writes.push(
						db
							.update(appTools)
							.set({
								title: sourceTool.title,
								icons: sourceTool.icons,
								executionTaskSupport: sourceTool.executionTaskSupport,
								annotations: sourceTool.annotations,
								writeCapability: sourceTool.writeCapability,
								meta: sourceTool.meta,
								updatedAt: new Date().toISOString(),
							})
							.where(eq(appTools.id, targetTool.id)),
					);

					results.push({
						targetAppId,
						targetAppName: targetApp.name,
						toolName: sourceToolId,
						action: "updated_metadata",
					});
				}
			}

			if (!schemaChanged && !descriptionChanged && !metadataChanged) {
				results.push({
					targetAppId,
					targetAppName: targetApp.name,
					toolName: sourceToolId,
					action: "skipped",
					reason: "Already in sync",
				});
			}
		}

		// Check for tools that exist in target but not in source (removed_tool)
		if (typesToApply.has("removed_tool")) {
			for (const [targetToolId] of targetToolsByToolId) {
				if (!sourceToolsByToolId.has(targetToolId)) {
					results.push({
						targetAppId,
						targetAppName: targetApp.name,
						toolName: targetToolId,
						action: "skipped",
						reason:
							"Tool exists in target but not in source — manual review needed",
					});
				}
			}
		}

		if (!dryRun && writes.length > 0) {
			await db.batch(batchNonEmpty(writes));
			writes.length = 0;
		}
	}

	// Build summary
	const prefix = dryRun ? "[DRY RUN] " : "";
	const created = results.filter(
		(r) => r.action === "created" || r.action === "would_create",
	).length;
	const updated = results.filter(
		(r) =>
			r.action === "updated_schema" ||
			r.action === "updated_description" ||
			r.action === "updated_metadata" ||
			r.action === "would_update",
	).length;
	const skippedCount = results.filter((r) => r.action === "skipped").length;

	const parts: string[] = [];
	if (created)
		parts.push(`${created} tool(s) ${dryRun ? "would be " : ""}created`);
	if (updated)
		parts.push(`${updated} tool(s) ${dryRun ? "would be " : ""}updated`);
	if (skippedCount) parts.push(`${skippedCount} skipped`);
	if (parts.length === 0) parts.push("Nothing to propagate");

	return {
		sourceAppId,
		sourceAppName: sourceApp.name,
		dryRun,
		results,
		summary: `${prefix}${parts.join(", ")} across ${targetAppIds.size} target app(s).`,
	};
}
