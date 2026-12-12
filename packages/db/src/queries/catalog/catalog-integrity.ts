import type { ToolSchemaSource } from "@tedix/api-contract/schemas/tools";
import {
	catalogToolSourcePolicy,
	fallbackCatalogSchemaSource,
} from "@tedix/db/queries/catalog/catalog-tool-sync";
import {
	and,
	asc,
	count,
	eq,
	inArray,
	isNotNull,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type {
	CatalogToolSource,
	ConnectorType,
	HealthStatus,
} from "../../schema/catalog";
import { batchNonEmpty, chunkForBoundParams } from "../../utils/batch";
import { prefixedColumns } from "../../utils/select";
import { catalogTables } from "./catalog-tables";
import { catalogNow } from "./clock";
import {
	extractVendorDomain,
	normalizeVendorName,
} from "./endpoint-normalization";
import {
	catalogMcpToolSourceHash,
	catalogMcpToolSourceRef,
	type Database,
	isTedixCatalogToolSource,
	mcpToolOutputSchema,
	normalizeExecutionTaskSupport,
	normalizeMcpInputSchema,
	normalizeToolAnnotations,
	normalizeToolIcons,
	normalizeToolMeta,
} from "./tool-source-policy";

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

export interface CheckCatalogIntegrityOptions {
	catalogAppId?: string;
	limit?: number;
	apply?: boolean;
}

export type CatalogIntegrityIssueSeverity = "error" | "warning";

export type CatalogIntegrityIssueCode =
	| "missing_base_app"
	| "missing_mcp_endpoint"
	| "empty_tool_snapshot"
	| "tool_count_mismatch"
	| "missing_schema_provenance"
	| "missing_output_schema"
	| "missing_annotations"
	| "unresolved_drift"
	| "brokered_service_connector";

export interface CatalogIntegrityIssue {
	catalogAppId: string;
	catalogAppName: string;
	catalogAppSlug: string | null;
	toolSource: CatalogToolSource;
	code: CatalogIntegrityIssueCode;
	severity: CatalogIntegrityIssueSeverity;
	count: number;
	summary: string;
	repairAction:
		| "backfill_provenance"
		| "update_tool_count"
		| "reconcile_app"
		| "none";
}

export interface CheckCatalogIntegrityResult {
	apply: boolean;
	catalogAppId: string | null;
	checkedApps: number;
	issueCount: number;
	errorCount: number;
	warningCount: number;
	repaired: {
		provenanceRows: number;
		toolCounts: number;
	};
	issues: CatalogIntegrityIssue[];
	summary: string;
}

interface CatalogIntegritySnapshot {
	apps: Array<{
		id: string;
		slug: string | null;
		name: string;
		toolSource: CatalogToolSource;
		healthStatus: HealthStatus | null;
		connectorType: ConnectorType;
		mcpToolCount: number | null;
		baseUrl: string | null;
		mcpEndpointNormalized: string | null;
		website: string | null;
	}>;
	statsByCatalogId: Map<
		string,
		{
			activeTools: number;
			missingProvenance: number;
			missingOutputSchema: number;
			missingAnnotations: number;
		}
	>;
	baseAppCountByCatalogId: Map<string, number>;
	unresolvedDriftCountByCatalogId: Map<string, number>;
	/**
	 * Vendor identity keys (`domain|normalizedName`) that already have a runnable
	 * (endpoint-backed) canonical catalog row. Used to tell a brokered connector
	 * that can be merged onto an existing official row (same vendor AND name)
	 * apart from one that merely shares a domain (e.g. BigQuery vs Gmail, both
	 * `google.com`) or has no runnable counterpart at all.
	 */
	canonicalVendorKeys: Set<string>;
}

function toNumber(value: unknown): number {
	return typeof value === "number" ? value : Number(value ?? 0);
}

function buildCatalogIntegrityIssues(
	snapshot: CatalogIntegritySnapshot,
): CatalogIntegrityIssue[] {
	const issues: CatalogIntegrityIssue[] = [];

	for (const app of snapshot.apps) {
		const stats = snapshot.statsByCatalogId.get(app.id) ?? {
			activeTools: 0,
			missingProvenance: 0,
			missingOutputSchema: 0,
			missingAnnotations: 0,
		};
		const baseAppCount = snapshot.baseAppCountByCatalogId.get(app.id) ?? 0;
		const unresolvedDriftCount =
			snapshot.unresolvedDriftCountByCatalogId.get(app.id) ?? 0;
		const expectedToolCount = app.mcpToolCount ?? 0;
		const label = app.slug ?? app.name;
		const policy = catalogToolSourcePolicy(app);

		if (policy.requiresBaseApp && baseAppCount === 0) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "missing_base_app",
				severity: "error",
				count: 1,
				summary: `${label} is ${app.toolSource} but has no linked platform base app.`,
				repairAction: "reconcile_app",
			});
		}

		if (
			policy.requiresMcpEndpoint &&
			!app.mcpEndpointNormalized &&
			!app.baseUrl
		) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "missing_mcp_endpoint",
				severity: "error",
				count: 1,
				summary: `${label} is upstream_mcp but has no MCP endpoint.`,
				repairAction: "none",
			});
		}

		if (stats.activeTools === 0 && policy.emptySnapshotIsIntegrityIssue) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "empty_tool_snapshot",
				severity: "warning",
				count: 1,
				summary: `${label} has no active catalog tool snapshot rows.`,
				repairAction: "reconcile_app",
			});
		}

		if (expectedToolCount !== stats.activeTools) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "tool_count_mismatch",
				severity: "warning",
				count: Math.abs(expectedToolCount - stats.activeTools),
				summary: `${label} stores mcpToolCount=${expectedToolCount}, but ${stats.activeTools} active snapshot rows exist.`,
				repairAction: "update_tool_count",
			});
		}

		if (stats.missingProvenance > 0) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "missing_schema_provenance",
				severity: "error",
				count: stats.missingProvenance,
				summary: `${label} has ${stats.missingProvenance} active tool snapshots missing schema provenance.`,
				repairAction: "backfill_provenance",
			});
		}

		if (policy.generatedSnapshotRequiresMetadata) {
			if (stats.missingOutputSchema > 0) {
				issues.push({
					catalogAppId: app.id,
					catalogAppName: app.name,
					catalogAppSlug: app.slug,
					toolSource: app.toolSource,
					code: "missing_output_schema",
					severity: "warning",
					count: stats.missingOutputSchema,
					summary: `${label} has ${stats.missingOutputSchema} generated tool snapshots without outputSchema.`,
					repairAction: "reconcile_app",
				});
			}

			if (stats.missingAnnotations > 0) {
				issues.push({
					catalogAppId: app.id,
					catalogAppName: app.name,
					catalogAppSlug: app.slug,
					toolSource: app.toolSource,
					code: "missing_annotations",
					severity: "warning",
					count: stats.missingAnnotations,
					summary: `${label} has ${stats.missingAnnotations} generated tool snapshots without MCP annotations.`,
					repairAction: "reconcile_app",
				});
			}
		}

		if (unresolvedDriftCount > 0) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "unresolved_drift",
				severity: "warning",
				count: unresolvedDriftCount,
				summary: `${label} has ${unresolvedDriftCount} unresolved drift report(s).`,
				repairAction: "reconcile_app",
			});
		}

		// Store-brokered connector with no public MCP endpoint (e.g. GitHub's
		// ChatGPT SERVICE connector). These can never be installed through Tedix
		// MCP. Read-only advisory: if the vendor already has a runnable canonical
		// row it is a merge candidate; otherwise it is discovery-only evidence.
		const isBrokeredConnector =
			(app.connectorType === "SERVICE" || app.connectorType === "NATIVE") &&
			!app.mcpEndpointNormalized &&
			!app.baseUrl &&
			(app.mcpToolCount ?? 0) === 0;
		if (isBrokeredConnector) {
			const domain = extractVendorDomain(app.website);
			// Require BOTH domain AND name to match a runnable row — a shared
			// domain alone (BigQuery vs Gmail, both google.com) is not a real
			// merge target.
			const hasCanonical = domain
				? snapshot.canonicalVendorKeys.has(
						`${domain}|${normalizeVendorName(app.name)}`,
					)
				: false;
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "brokered_service_connector",
				severity: "warning",
				count: 1,
				summary: hasCanonical
					? `${label} is a store-brokered connector with no MCP endpoint, but a runnable official row exists for its vendor — merge it in as a store listing.`
					: `${label} is a store-brokered connector with no public MCP endpoint and no runnable counterpart — keep as discovery-only listing evidence.`,
				repairAction: "none",
			});
		}
	}

	return issues;
}

async function getCatalogIntegritySnapshot(
	db: Database,
	options: Pick<CheckCatalogIntegrityOptions, "catalogAppId" | "limit">,
): Promise<CatalogIntegritySnapshot> {
	const { appCatalog, appCatalogMcpTools, apps, upstreamDriftReports } =
		catalogTables(db);
	const limit = Math.min(Math.max(options.limit ?? 1000, 1), 10_000);
	const appWhere = and(
		eq(appCatalog.status, "ENABLED"),
		options.catalogAppId ? eq(appCatalog.id, options.catalogAppId) : undefined,
	);
	const catalogApps = await db
		.select({
			id: appCatalog.id,
			slug: appCatalog.slug,
			name: appCatalog.name,
			toolSource: appCatalog.toolSource,
			healthStatus: appCatalog.healthStatus,
			connectorType: appCatalog.connectorType,
			mcpToolCount: appCatalog.mcpToolCount,
			baseUrl: appCatalog.baseUrl,
			mcpEndpointNormalized: appCatalog.mcpEndpointNormalized,
			website: appCatalog.website,
		})
		.from(appCatalog)
		.where(appWhere)
		.orderBy(asc(appCatalog.name))
		.limit(limit);

	// Vendor identity keys (domain|name) that already have a runnable
	// (endpoint-backed) canonical catalog row. Computed over ALL enabled apps
	// (not just the snapshot window) so a single-app integrity check can still
	// detect a sibling official entry. Keyed by domain AND name so a mere
	// shared-domain coincidence (BigQuery vs Gmail) is not treated as a target.
	const canonicalVendorRows = await db
		.select({ website: appCatalog.website, name: appCatalog.name })
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				isNotNull(appCatalog.mcpEndpointNormalized),
			),
		);
	const canonicalVendorKeys = new Set<string>();
	for (const row of canonicalVendorRows) {
		const domain = extractVendorDomain(row.website);
		if (domain)
			canonicalVendorKeys.add(`${domain}|${normalizeVendorName(row.name)}`);
	}

	if (catalogApps.length === 0) {
		return {
			apps: [],
			statsByCatalogId: new Map(),
			baseAppCountByCatalogId: new Map(),
			unresolvedDriftCountByCatalogId: new Map(),
			canonicalVendorKeys,
		};
	}

	const catalogAppIds = catalogApps.map((app) => app.id);
	const idChunks = chunkForBoundParams(catalogAppIds, 50);
	const toolStats: Array<{
		catalogAppId: string;
		activeTools: number;
		missingProvenance: number;
		missingOutputSchema: number;
		missingAnnotations: number;
	}> = [];
	const baseAppCounts: Array<{
		catalogAppId: string | null;
		value: number;
	}> = [];
	const unresolvedDriftCounts: Array<{
		catalogAppId: string;
		value: number;
	}> = [];

	for (const ids of idChunks) {
		const chunkToolStats = await db
			.select({
				catalogAppId: appCatalogMcpTools.catalogAppId,
				activeTools: count(),
				missingProvenance: sql<number>`sum(case when ${appCatalogMcpTools.schemaDialect} is null or ${appCatalogMcpTools.schemaSource} is null or ${appCatalogMcpTools.schemaSourceRef} is null or ${appCatalogMcpTools.schemaSourceHash} is null or ${appCatalogMcpTools.schemaSyncedAt} is null then 1 else 0 end)`,
				missingOutputSchema: sql<number>`sum(case when ${appCatalogMcpTools.outputSchema} is null then 1 else 0 end)`,
				missingAnnotations: sql<number>`sum(case when ${appCatalogMcpTools.annotations} is null then 1 else 0 end)`,
			})
			.from(appCatalogMcpTools)
			.where(
				and(
					inArray(appCatalogMcpTools.catalogAppId, ids),
					isNull(appCatalogMcpTools.removedAt),
				),
			)
			.groupBy(appCatalogMcpTools.catalogAppId);
		toolStats.push(...chunkToolStats);

		const chunkBaseAppCounts = await db
			.select({
				catalogAppId: apps.catalogAppId,
				value: count(),
			})
			.from(apps)
			.where(and(inArray(apps.catalogAppId, ids), isNull(apps.sourceAppId)))
			.groupBy(apps.catalogAppId);
		baseAppCounts.push(...chunkBaseAppCounts);

		const chunkUnresolvedDriftCounts = await db
			.select({
				catalogAppId: upstreamDriftReports.catalogAppId,
				value: count(),
			})
			.from(upstreamDriftReports)
			.where(
				and(
					inArray(upstreamDriftReports.catalogAppId, ids),
					isNull(upstreamDriftReports.resolvedAt),
				),
			)
			.groupBy(upstreamDriftReports.catalogAppId);
		unresolvedDriftCounts.push(...chunkUnresolvedDriftCounts);
	}

	return {
		apps: catalogApps,
		statsByCatalogId: new Map(
			toolStats.map((row) => [
				row.catalogAppId,
				{
					activeTools: toNumber(row.activeTools),
					missingProvenance: toNumber(row.missingProvenance),
					missingOutputSchema: toNumber(row.missingOutputSchema),
					missingAnnotations: toNumber(row.missingAnnotations),
				},
			]),
		),
		baseAppCountByCatalogId: new Map(
			baseAppCounts.flatMap((row) =>
				row.catalogAppId ? [[row.catalogAppId, toNumber(row.value)]] : [],
			),
		),
		unresolvedDriftCountByCatalogId: new Map(
			unresolvedDriftCounts.map((row) => [
				row.catalogAppId,
				toNumber(row.value),
			]),
		),
		canonicalVendorKeys,
	};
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
	const { appCatalog, appCatalogMcpTools, apps, appTools } = catalogTables(db);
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

export async function checkCatalogIntegrity(
	db: Database,
	options: CheckCatalogIntegrityOptions = {},
): Promise<CheckCatalogIntegrityResult> {
	const { appCatalog } = catalogTables(db);
	const apply = options.apply ?? false;
	const initialSnapshot = await getCatalogIntegritySnapshot(db, options);
	const initialIssues = buildCatalogIntegrityIssues(initialSnapshot);
	const repaired = {
		provenanceRows: 0,
		toolCounts: 0,
	};

	if (apply && initialIssues.length > 0) {
		const provenanceIssue = initialIssues.some(
			(issue) => issue.repairAction === "backfill_provenance",
		);
		if (provenanceIssue) {
			const result = await backfillCatalogToolProvenance(db, {
				catalogAppId: options.catalogAppId,
				limit: 10_000,
				dryRun: false,
			});
			repaired.provenanceRows = result.updated;
		}

		const toolCountIssues = initialIssues.filter(
			(issue) => issue.repairAction === "update_tool_count",
		);
		const toolCountWrites: BatchItem<"sqlite">[] = [];
		for (const issue of toolCountIssues) {
			const stats = initialSnapshot.statsByCatalogId.get(issue.catalogAppId);
			toolCountWrites.push(
				db
					.update(appCatalog)
					.set({
						// GROUP BY yields no row when the active snapshot is empty.
						mcpToolCount: stats?.activeTools ?? 0,
						updatedAt: catalogNow(db),
					})
					.where(eq(appCatalog.id, issue.catalogAppId)),
			);
			repaired.toolCounts++;
		}
		if (toolCountWrites.length > 0) {
			await db.batch(batchNonEmpty(toolCountWrites));
		}
	}

	const snapshot = apply
		? await getCatalogIntegritySnapshot(db, options)
		: initialSnapshot;
	const allIssues = buildCatalogIntegrityIssues(snapshot);
	const errorCount = allIssues.filter(
		(issue) => issue.severity === "error",
	).length;
	const warningCount = allIssues.length - errorCount;

	return {
		apply,
		catalogAppId: options.catalogAppId ?? null,
		checkedApps: snapshot.apps.length,
		issueCount: allIssues.length,
		errorCount,
		warningCount,
		repaired,
		issues: allIssues.slice(0, 200),
		summary: `${snapshot.apps.length} catalog app(s) checked: ${errorCount} error(s), ${warningCount} warning(s). Repaired ${repaired.provenanceRows} provenance row(s) and ${repaired.toolCounts} tool count(s).`,
	};
}
