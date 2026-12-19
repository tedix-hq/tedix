/**
 * App Catalog Queries — Health metrics update and MCP app listings.
 */

import {
	and,
	eq,
	exists,
	gt,
	inArray,
	isNotNull,
	isNull,
	sql,
} from "drizzle-orm";
import { coreStore } from "../../core-store/dialect";
import type { CatalogApp } from "../../schema/catalog";
import { chunkForBoundParams } from "../../utils/batch";
import { catalogTables } from "./catalog-tables";
import { catalogNow } from "./clock";
import { getCatalogAppById } from "./get-app";
import type { McpScanResult } from "./health-metrics";
import { calculateCatalogAppUptime } from "./health-history";
import type { DbClient as Database } from "../../client";

/** Enabled provider endpoints selected by the frequent scan cron. */
export async function listActiveProviderCatalogApps(
	db: Database,
	slugs: readonly string[],
): Promise<Array<{ id: string; slug: string }>> {
	if (slugs.length === 0) return [];
	const { appCatalog } = catalogTables(db);
	const results: Array<{ id: string; slug: string }> = [];
	// D1 caps bound parameters at 100 per statement; chunk the slug IN() list.
	for (const chunk of chunkForBoundParams([...new Set(slugs)], 50)) {
		const rows = await db
			.select({ id: appCatalog.id, slug: appCatalog.slug })
			.from(appCatalog)
			.where(
				and(
					inArray(appCatalog.slug, chunk),
					eq(appCatalog.status, "ENABLED"),
					isNotNull(appCatalog.mcpEndpointNormalized),
				),
			);
		results.push(
			...rows.flatMap((row) =>
				row.slug ? [{ id: row.id, slug: row.slug }] : [],
			),
		);
	}
	return results;
}

/**
 * Update catalog app health metrics from health check result
 */
export async function updateCatalogAppHealthMetrics(
	db: Database,
	catalogAppId: string,
	result: McpScanResult,
): Promise<CatalogApp | null> {
	const { appCatalog } = catalogTables(db);
	// Calculate consecutive failures
	const app = await getCatalogAppById(db, catalogAppId);
	if (!app) return null;

	const consecutiveFailures =
		result.status === "healthy" || result.status === "degraded"
			? 0
			: (app.healthData?.consecutiveFailures ?? 0) + 1;

	// Calculate uptime
	const uptime = await calculateCatalogAppUptime(db, catalogAppId);

	// Only stamp `updatedAt` when the scan actually observed a change.
	//
	// This runs on every scheduled scan of every app, and `app_catalog.updatedAt`
	// is public: the directory page renders it as "Directory updated" and emits it
	// as schema.org `dateModified`, and the catalog offers a sortBy=updatedAt.
	// Bumping unconditionally made every app claim to have been updated at scan
	// cadence — a listing untouched for months still read "updated 2 hours ago",
	// `dateModified` churned without any content change, and the sort degenerated
	// into scan order.
	//
	// Poll timestamps are deliberately excluded from this comparison:
	// healthData.lastCheckedAt and mcpMetadata.lastScannedAt change on every scan
	// by definition, so counting them would make the check vacuous. They are still
	// written — only the freshness stamp is conditional.
	const observedChange =
		app.healthStatus !== result.status ||
		app.mcpToolCount !== (result.toolCount ?? app.mcpToolCount) ||
		app.mcpResourceCount !== (result.resourceCount ?? app.mcpResourceCount) ||
		app.mcpPromptCount !== (result.promptCount ?? app.mcpPromptCount) ||
		app.protocolVersion !== (result.protocolVersion ?? app.protocolVersion) ||
		app.supportsResources !==
			(result.supportsResources ?? app.supportsResources) ||
		app.supportsPrompts !== (result.supportsPrompts ?? app.supportsPrompts) ||
		app.supportsSampling !==
			(result.supportsSampling ?? app.supportsSampling) ||
		app.supportsRoots !== (result.supportsRoots ?? app.supportsRoots) ||
		app.mcpMetadata?.serverName !==
			(result.serverName ?? app.mcpMetadata?.serverName) ||
		app.mcpMetadata?.serverVersion !==
			(result.serverVersion ?? app.mcpMetadata?.serverVersion);

	await db
		.update(appCatalog)
		.set({
			healthStatus: result.status,
			healthData: {
				lastCheckedAt: result.checkedAt,
				connectTimeMs: result.connectTimeMs ?? null,
				uptimePercent: uptime,
				consecutiveFailures,
				errorMessage: result.errorMessage ?? null,
				transportUsed: result.transportUsed ?? null,
			},
			mcpMetadata: {
				serverName: result.serverName ?? app.mcpMetadata?.serverName,
				serverVersion: result.serverVersion ?? app.mcpMetadata?.serverVersion,
				lastScannedAt: result.checkedAt,
				protocolObservedAt: result.protocolVersion
					? result.checkedAt
					: app.mcpMetadata?.protocolObservedAt,
				capabilities: result.capabilities ?? app.mcpMetadata?.capabilities,
				instructions: result.instructions ?? app.mcpMetadata?.instructions,
			},
			mcpToolCount: result.toolCount ?? app.mcpToolCount,
			mcpResourceCount: result.resourceCount ?? app.mcpResourceCount,
			mcpPromptCount: result.promptCount ?? app.mcpPromptCount,
			// MCP protocol feature tracking
			protocolVersion: result.protocolVersion ?? app.protocolVersion,
			supportsResources: result.supportsResources ?? app.supportsResources,
			supportsPrompts: result.supportsPrompts ?? app.supportsPrompts,
			supportsSampling: result.supportsSampling ?? app.supportsSampling,
			supportsRoots: result.supportsRoots ?? app.supportsRoots,
			...(observedChange ? { updatedAt: catalogNow(db) } : {}),
		})
		.where(eq(appCatalog.id, catalogAppId));

	return getCatalogAppById(db, catalogAppId);
}

export function listInstalledMcpCatalogApps(
	db: Database,
	afterId: string,
	limit: number,
) {
	const { appCatalog, apps } = catalogTables(db);
	const eligible = and(
		eq(appCatalog.status, "ENABLED"),
		eq(appCatalog.toolSource, "upstream_mcp"),
		isNotNull(appCatalog.mcpEndpointNormalized),
	);
	return db
		.select()
		.from(appCatalog)
		.where(
			and(
				gt(appCatalog.id, afterId),
				// Keep D1 on the ordered ID seek. A secondary catalog index
				// would read and sort the remaining cohort on every page.
				coreStore(db) === "postgres"
					? eligible
					: sql`CASE WHEN ${eligible} THEN 1 END = 1`,
				exists(
					db
						.select({ id: apps.id })
						.from(apps)
						.where(
							and(
								eq(apps.catalogAppId, appCatalog.id),
								isNull(apps.sourceAppId),
							),
						)
						.limit(1),
				),
			),
		)
		.orderBy(appCatalog.id)
		.limit(limit);
}
