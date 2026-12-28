import {
	and,
	asc,
	count,
	eq,
	inArray,
	isNotNull,
	isNull,
	sql,
} from "drizzle-orm";
import type {
	CatalogToolSource,
	ConnectorType,
	HealthStatus,
} from "../../schema/catalog";
import { chunkForBoundParams } from "../../utils/batch";
import {
	extractVendorDomain,
	normalizeVendorName,
} from "./endpoint-normalization";
import type { DbClient as Database } from "../../client";
import { appCatalog, apps } from "../../schema-pg/tables/access";
import {
	appCatalogMcpTools,
	upstreamDriftReports,
} from "../../schema-pg/tables/app-catalog";

export interface CatalogIntegritySnapshot {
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

export async function getCatalogIntegritySnapshot(
	db: Database,
	options: { catalogAppId?: string; limit?: number },
): Promise<CatalogIntegritySnapshot> {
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
