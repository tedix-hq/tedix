/**
 * App Catalog Queries — Health metrics update and MCP app listings.
 */

import { and, eq, exists, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { pgTextArray } from "../../core-store/pg-sql";
import type { CatalogApp } from "../../schema/catalog";
import { appCatalog, apps } from "../../schema-pg/tables/access";
import { catalogNow } from "./clock";
import { getCatalogAppById } from "./get-app";
import type { McpScanResult } from "./health-metrics";
import { calculateCatalogAppUptime } from "./health-history";
import type { DbClient as Database } from "../../client";
import type { AppScanFailure } from "@tedix/api-contract/schemas/app-tools";

// A sync can fail after a healthy response. Preserve the endpoint metrics
// and never attach an older batch's failure to a newer scan.
export async function recordCatalogScanFailure(
	db: Database,
	id: string,
	checkedAt: string,
	reason: AppScanFailure,
) {
	await db
		.update(appCatalog)
		.set({
			healthData: sql`coalesce(${appCatalog.healthData}, '{}'::jsonb) || jsonb_build_object('scanFailure', ${reason}::text)`,
		})
		.where(
			and(
				eq(appCatalog.id, id),
				sql`coalesce(${appCatalog.healthData}->>'lastCheckedAt', '') <= ${checkedAt}`,
			),
		);
}

export async function getCatalogScanFailure(db: Database, id: string) {
	const [row] = await db
		.select({
			reason: sql<string | null>`${appCatalog.healthData}->>'scanFailure'`.as(
				"scan_failure",
			),
		})
		.from(appCatalog)
		.where(eq(appCatalog.id, id));
	return row?.reason;
}

/** Enabled provider endpoints selected by the frequent scan cron. */
export async function listActiveProviderCatalogApps(
	db: Database,
	slugs: readonly string[],
): Promise<Array<{ id: string; slug: string }>> {
	if (slugs.length === 0) return [];
	const rows = await db
		.select({ id: appCatalog.id, slug: appCatalog.slug })
		.from(appCatalog)
		.where(
			and(
				sql`${appCatalog.slug} = ANY(${pgTextArray([...new Set(slugs)])}::text[])`,
				eq(appCatalog.status, "ENABLED"),
				isNotNull(appCatalog.mcpEndpointNormalized),
			),
		);
	return rows.flatMap((row) =>
		row.slug ? [{ id: row.id, slug: row.slug }] : [],
	);
}

/**
 * Update catalog app health metrics from health check result
 */
export async function updateCatalogAppHealthMetrics(
	db: Database,
	catalogAppId: string,
	result: McpScanResult & { scanFailure?: AppScanFailure },
): Promise<CatalogApp | null> {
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
				scanFailure: result.scanFailure,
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
			...(observedChange ? { updatedAt: catalogNow() } : {}),
		})
		.where(eq(appCatalog.id, catalogAppId));

	return getCatalogAppById(db, catalogAppId);
}

export function listInstalledMcpCatalogApps(
	db: Database,
	afterId: string,
	limit: number,
) {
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
				eligible,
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
