import { normalizeMcpInputSchema } from "@tedix/api-contract/utils/normalize-tool-schema";
import type { ToolSchemaSource } from "@tedix/api-contract/schemas/tools";
import { and, asc, count, eq, inArray, isNull, or } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { batchNonEmpty, chunkForBoundParams } from "../../utils/batch";
import { prefixedColumns } from "../../utils/select";
import { fallbackCatalogSchemaSource } from "./catalog-tool-schema-policy";
import {
	catalogMcpToolSourceHash,
	catalogMcpToolSourceRef,
} from "./mcp-tool-source";
import type { DbClient as Database } from "../../client";
import { isTedixCatalogToolSource } from "./tool-source-policy";
import {
	mcpToolOutputSchema,
	normalizeExecutionTaskSupport,
	normalizeToolAnnotations,
	normalizeToolIcons,
	normalizeToolMeta,
} from "./tool-metadata";
import { appCatalog, apps } from "../../schema-pg/tables/access";
import { appCatalogMcpTools } from "../../schema-pg/tables/app-catalog";
import { appTools } from "../../schema-pg/tables/apps";

export interface BackfillCatalogToolProvenanceOptions {
	catalogAppId?: string;
	limit?: number;
	dryRun?: boolean;
}

export interface BackfillCatalogToolProvenanceItem {
	catalogAppId: string;
	catalogAppName: string;
	toolName: string;
	schemaSource: ToolSchemaSource;
	schemaSourceRef: string;
	schemaSourceHash: string;
	sourceCopiedFromAppTool: boolean;
	action: "would_update" | "updated";
}

export interface BackfillCatalogToolProvenanceResult {
	dryRun: boolean;
	catalogAppId: string | null;
	totalMissing: number;
	planned: number;
	updated: number;
	remaining: number;
	items: BackfillCatalogToolProvenanceItem[];
	summary: string;
}

/**
 * Fill provenance columns for catalog tool snapshot rows created before schema
 * provenance was added. New scans/projections already write these fields.
 */
export async function backfillCatalogToolProvenance(
	db: Database,
	options: BackfillCatalogToolProvenanceOptions = {},
): Promise<BackfillCatalogToolProvenanceResult> {
	const dryRun = options.dryRun ?? true;
	const limit = Math.min(Math.max(options.limit ?? 500, 1), 10_000);
	const missingWhere = and(
		isNull(appCatalogMcpTools.removedAt),
		options.catalogAppId
			? eq(appCatalogMcpTools.catalogAppId, options.catalogAppId)
			: undefined,
		or(
			isNull(appCatalogMcpTools.schemaDialect),
			isNull(appCatalogMcpTools.schemaSource),
			isNull(appCatalogMcpTools.schemaSourceRef),
			isNull(appCatalogMcpTools.schemaSourceHash),
			isNull(appCatalogMcpTools.schemaSyncedAt),
		),
	);

	const totalRows = await db
		.select({ value: count() })
		.from(appCatalogMcpTools)
		.innerJoin(appCatalog, eq(appCatalogMcpTools.catalogAppId, appCatalog.id))
		.where(missingWhere);
	const totalMissing = Number(totalRows[0]?.value ?? 0);

	// The tool columns are prefixed because `app_catalog_mcp_tools.id` and
	// `app_catalog.id` are both emitted as plain `id`: D1 collapsed them, so
	// `tool.id` read back the *catalog* id and every catalog field shifted left
	// (`catalog.id` held the name, `catalog.toolSource` was undefined). The
	// backfill then updated `where id = <catalogAppId>`, matching no tool row,
	// and still reported those rows as repaired.
	const rows = await db
		.select({
			tool: prefixedColumns(appCatalogMcpTools, "tool"),
			catalog: {
				id: appCatalog.id,
				name: appCatalog.name,
				toolSource: appCatalog.toolSource,
			},
		})
		.from(appCatalogMcpTools)
		.innerJoin(appCatalog, eq(appCatalogMcpTools.catalogAppId, appCatalog.id))
		.where(missingWhere)
		.orderBy(asc(appCatalog.name), asc(appCatalogMcpTools.toolName))
		.limit(limit);

	const projectableCatalogIds = [
		...new Set(
			rows
				.filter(({ catalog }) => isTedixCatalogToolSource(catalog.toolSource))
				.map(({ catalog }) => catalog.id),
		),
	];
	const baseAppByCatalogId = new Map<string, typeof apps.$inferSelect>();
	// Each catalog id lives in exactly one chunk, so the per-app
	// first-created-wins pick below is unaffected by chunking.
	for (const chunk of chunkForBoundParams(projectableCatalogIds, 50)) {
		const baseApps = await db
			.select()
			.from(apps)
			.where(and(inArray(apps.catalogAppId, chunk), isNull(apps.sourceAppId)))
			.orderBy(asc(apps.catalogAppId), asc(apps.createdAt));
		for (const baseApp of baseApps) {
			if (!baseApp.catalogAppId) continue;
			if (baseAppByCatalogId.has(baseApp.catalogAppId)) continue;
			baseAppByCatalogId.set(baseApp.catalogAppId, baseApp);
		}
	}

	const baseAppIds = [
		...new Set([...baseAppByCatalogId.values()].map((app) => app.id)),
	];
	const baseAppToolByKey = new Map<string, typeof appTools.$inferSelect>();
	const catalogIdByBaseAppId = new Map(
		[...baseAppByCatalogId.entries()].map(([catalogAppId, app]) => [
			app.id,
			catalogAppId,
		]),
	);
	for (const chunk of chunkForBoundParams(baseAppIds, 50)) {
		const sourceTools = await db
			.select()
			.from(appTools)
			.where(inArray(appTools.appId, chunk));
		for (const sourceTool of sourceTools) {
			const catalogAppId = catalogIdByBaseAppId.get(sourceTool.appId);
			if (!catalogAppId) continue;
			baseAppToolByKey.set(`${catalogAppId}:${sourceTool.toolId}`, sourceTool);
		}
	}

	const now = new Date().toISOString();
	const planned: Array<{
		toolId: string;
		set: Partial<typeof appCatalogMcpTools.$inferInsert>;
		item: BackfillCatalogToolProvenanceItem;
	}> = [];

	for (const { tool, catalog } of rows) {
		const sourceTool = baseAppToolByKey.get(`${catalog.id}:${tool.toolName}`);
		const inputSchema = normalizeMcpInputSchema(tool.inputSchema);
		const annotations = normalizeToolAnnotations(tool.annotations);
		const outputSchema = mcpToolOutputSchema(tool.outputSchema, annotations);
		const schemaSourceRef =
			sourceTool?.schemaSourceRef ??
			catalogMcpToolSourceRef(catalog.id, tool.toolName);
		const schemaSourceHash =
			sourceTool?.schemaSourceHash ??
			(await catalogMcpToolSourceHash({
				toolName: tool.toolName,
				title: tool.title,
				description: tool.description,
				inputSchema,
				outputSchema,
				icons: normalizeToolIcons(tool.icons),
				executionTaskSupport: normalizeExecutionTaskSupport({
					taskSupport: tool.executionTaskSupport,
				}),
				annotations,
				meta: normalizeToolMeta(tool.meta),
			}));
		const schemaSource =
			sourceTool?.schemaSource ??
			fallbackCatalogSchemaSource(catalog.toolSource);
		const schemaDialect = sourceTool?.schemaDialect ?? "json-schema-2020-12";
		const schemaSyncedAt = sourceTool?.schemaSyncedAt ?? now;
		const item = {
			catalogAppId: catalog.id,
			catalogAppName: catalog.name,
			toolName: tool.toolName,
			schemaSource,
			schemaSourceRef,
			schemaSourceHash,
			sourceCopiedFromAppTool: Boolean(sourceTool),
			action: dryRun ? "would_update" : "updated",
		} satisfies BackfillCatalogToolProvenanceItem;

		planned.push({
			toolId: tool.id,
			set: {
				schemaDialect,
				schemaSource,
				schemaSourceRef,
				schemaSourceHash,
				schemaSyncedAt,
			},
			item,
		});
	}

	if (!dryRun && planned.length > 0) {
		const writes: BatchItem<"sqlite">[] = planned.map((mutation) =>
			db
				.update(appCatalogMcpTools)
				.set(mutation.set)
				.where(eq(appCatalogMcpTools.id, mutation.toolId)),
		);
		await db.batch(batchNonEmpty(writes));
	}

	const remaining = Math.max(totalMissing - (dryRun ? 0 : planned.length), 0);
	const updated = dryRun ? 0 : planned.length;

	return {
		dryRun,
		catalogAppId: options.catalogAppId ?? null,
		totalMissing,
		planned: planned.length,
		updated,
		remaining,
		items: planned.slice(0, 50).map((mutation) => mutation.item),
		summary: dryRun
			? `Would backfill ${planned.length} of ${totalMissing} catalog tool provenance rows.`
			: `Backfilled ${updated} catalog tool provenance rows; ${remaining} remaining.`,
	};
}
