/**
 * App Catalog Queries — MCP scan backlog selection and summary.
 */

import {
	and,
	eq,
	inArray,
	notInArray,
	or,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { pgTextArray } from "../../core-store/pg-sql";
import type { CatalogApp } from "../../schema/catalog";
import { appCatalog } from "../../schema-pg/tables/access";
import { listActiveProviderCatalogApps } from "./catalog-health-apps";
import type { DbClient as Database } from "../../client";

const lastCheckedAt = sql`${appCatalog.healthData} #>> '{"lastCheckedAt"}'::text[]`;
const lastScannedAt = sql`${appCatalog.mcpMetadata} #>> '{"lastScannedAt"}'::text[]`;
const metadataEndpoint = sql`${appCatalog.mcpMetadata} #>> '{"endpoint"}'::text[]`;
const consecutiveFailures = sql`CASE WHEN jsonb_typeof(${appCatalog.healthData} #> '{"consecutiveFailures"}'::text[]) = 'number' THEN (${appCatalog.healthData} #>> '{"consecutiveFailures"}'::text[])::numeric END`;

/** ASCII-only case folding, without locale-specific ILIKE. */
function asciiLike(column: SQLWrapper, pattern: string): SQL {
	return sql`translate(${column}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${pattern}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE ''`;
}

/**
 * Get catalog apps that need scanning
 * Prioritizes apps that:
 * 1. Have never been scanned (unknown status)
 * 2. Were last scanned longest ago
 * 3. Have been unhealthy (to detect recovery)
 */
export async function getCatalogAppsNeedingScan(
	db: Database,
	options: {
		limit?: number;
		maxAgeHours?: number;
		catalogAppIds?: string[];
		/** Targeted rescan by slug, for callers that know an app only by name. */
		catalogAppSlugs?: string[];
		frequentProviderSlugs?: string[];
	} = {},
): Promise<CatalogApp[]> {
	const {
		limit = 25,
		maxAgeHours = 24,
		catalogAppIds,
		catalogAppSlugs,
	} = options;

	// Targeted rescan: bypass age filter, just fetch the requested apps.
	if (catalogAppIds?.length || catalogAppSlugs?.length) {
		return db
			.select()
			.from(appCatalog)
			.where(
				and(
					or(
						sql`${appCatalog.id} = ANY(${pgTextArray(catalogAppIds ?? [])}::text[])`,
						sql`${appCatalog.slug} = ANY(${pgTextArray(catalogAppSlugs ?? [])}::text[])`,
					),
					sql`${appCatalog.mcpEndpointNormalized} IS NOT NULL`,
				),
			);
	}

	if (options.frequentProviderSlugs?.length) {
		const providers = await listActiveProviderCatalogApps(
			db,
			options.frequentProviderSlugs,
		);
		const active = providers.length
			? await getCatalogAppsNeedingScan(db, {
					catalogAppIds: providers.map((app) => app.id),
				})
			: [];
		const general = await getCatalogAppsNeedingScan(db, { limit, maxAgeHours });
		// Preserve both bounded cohorts, scanning overlapping endpoints only once.
		return [
			...new Map([...active, ...general].map((app) => [app.id, app])).values(),
		];
	}

	const standardCutoff = new Date(
		Date.now() - maxAgeHours * 60 * 60 * 1000,
	).toISOString();
	// Re-scan authenticated/blocked and repeated zero-inventory unhealthy apps
	// less frequently to avoid burning scan budget on low-value long-tail rows.
	const gatedCutoff = new Date(
		Date.now() - Math.max(maxAgeHours * 3, 7 * 24) * 60 * 60 * 1000,
	).toISOString();
	const repeatedUnhealthyZeroInventory = sql`
		${appCatalog.healthStatus} = 'unhealthy'
		AND ${appCatalog.mcpToolCount} = 0
		AND ${appCatalog.mcpResourceCount} = 0
		AND ${appCatalog.mcpPromptCount} = 0
		AND COALESCE(${consecutiveFailures}, 0) >= 3
	`;

	return db
		.select()
		.from(appCatalog)
		.where(
			and(
				sql`${appCatalog.mcpEndpointNormalized} IS NOT NULL`,
				eq(appCatalog.status, "ENABLED"),
				or(
					// Never checked
					eq(appCatalog.healthStatus, "unknown"),
					sql`${lastCheckedAt} IS NULL`,
					// Known auth/blocked endpoints: weekly cadence
					and(
						inArray(appCatalog.healthStatus, ["requires_auth", "blocked"]),
						sql`${lastCheckedAt} < ${gatedCutoff}`,
					),
					// Auth-gated zero-inventory endpoints still need a lighter manifest
					// discovery pass. A recent failed auth handshake should not block
					// public .well-known/mcp.json ingestion for a full week.
					and(
						inArray(appCatalog.healthStatus, ["requires_auth", "blocked"]),
						eq(appCatalog.mcpToolCount, 0),
						eq(appCatalog.mcpResourceCount, 0),
						eq(appCatalog.mcpPromptCount, 0),
						or(
							sql`${lastScannedAt} IS NULL`,
							sql`${lastScannedAt} < ${standardCutoff}`,
						),
					),
					// Repeated unhealthy zero-inventory endpoints are low-value; revisit
					// weekly so active/healthy provider inventory is not starved.
					and(
						repeatedUnhealthyZeroInventory,
						sql`${lastCheckedAt} < ${gatedCutoff}`,
					),
					// Everything else: standard cadence
					and(
						notInArray(appCatalog.healthStatus, ["requires_auth", "blocked"]),
						sql`NOT (${repeatedUnhealthyZeroInventory})`,
						sql`${lastCheckedAt} < ${standardCutoff}`,
					),
				),
			),
		)
		.orderBy(
			// First-party protocol readiness must not sit behind the public catalog
			// backlog. This changes ordering only: age and auth cadence gates above
			// still decide whether a Tedix-owned endpoint is due.
			sql`CASE
				WHEN ${asciiLike(metadataEndpoint, "%.tedix.dev/%")}
					OR ${asciiLike(appCatalog.mcpEndpointNormalized, "%.tedix.dev/%")}
					OR ${asciiLike(appCatalog.mcpEndpointNormalized, "https://tedix.dev/%")}
					THEN 0
				WHEN EXISTS (
					SELECT 1 FROM apps
					WHERE apps.catalog_app_id = ${appCatalog.id}
						AND apps.source_app_id IS NULL
				) THEN 1
				WHEN ${appCatalog.healthStatus} IN ('healthy', 'degraded')
					AND (${appCatalog.mcpToolCount} > 0 OR ${appCatalog.mcpResourceCount} > 0 OR ${appCatalog.mcpPromptCount} > 0) THEN 2
				WHEN ${appCatalog.healthStatus} = 'unknown' THEN 3
				WHEN ${appCatalog.healthStatus} IN ('requires_auth', 'blocked')
					AND ${appCatalog.mcpToolCount} = 0
					AND ${appCatalog.mcpResourceCount} = 0
					AND ${appCatalog.mcpPromptCount} = 0
					THEN 4
				WHEN ${appCatalog.healthStatus} = 'unhealthy'
					AND NOT (${repeatedUnhealthyZeroInventory}) THEN 5
				WHEN ${appCatalog.healthStatus} = 'unhealthy' THEN 6
				WHEN ${appCatalog.healthStatus} = 'blocked' THEN 7
				ELSE 8
			END`,
			sql`COALESCE(${lastScannedAt}, ${lastCheckedAt}, '1970-01-01T00:00:00.000Z')`,
		)
		.limit(limit);
}

export interface CatalogScanBacklogSummary {
	totalEnabledMcp: number;
	dueNow: number;
	staleOver24h: number;
	staleOver7d: number;
	skippedRequiresAuth: number;
	skippedBlocked: number;
	blockedZeroToolCandidates: number;
	unhealthyZeroToolCandidates: number;
}

export function isTedixOwnedMcpEndpoint(
	endpoint: string | null,
): endpoint is string {
	if (!endpoint) return false;
	try {
		const hostname = new URL(endpoint).hostname.toLowerCase();
		return hostname === "tedix.dev" || hostname.endsWith(".tedix.dev");
	} catch {
		return false;
	}
}

/**
 * Summarize the catalog scan backlog using the same policy as
 * getCatalogAppsNeedingScan(). This makes "no apps need scans" explicit:
 * actionable apps may be clear while auth-gated/blocked endpoints are skipped.
 */
export async function getCatalogScanBacklogSummary(
	db: Database,
	options: { maxAgeHours?: number } = {},
): Promise<CatalogScanBacklogSummary> {
	const { maxAgeHours = 24 } = options;
	const standardCutoff = new Date(
		Date.now() - maxAgeHours * 60 * 60 * 1000,
	).toISOString();
	const stale24hCutoff = new Date(
		Date.now() - 24 * 60 * 60 * 1000,
	).toISOString();
	const stale7dCutoff = new Date(
		Date.now() - 7 * 24 * 60 * 60 * 1000,
	).toISOString();
	const gatedCutoff = new Date(
		Date.now() - Math.max(maxAgeHours * 3, 7 * 24) * 60 * 60 * 1000,
	).toISOString();
	const repeatedUnhealthyZeroInventory = sql`
		${appCatalog.healthStatus} = 'unhealthy'
		AND ${appCatalog.mcpToolCount} = 0
		AND ${appCatalog.mcpResourceCount} = 0
		AND ${appCatalog.mcpPromptCount} = 0
		AND COALESCE(${consecutiveFailures}, 0) >= 3
	`;

	const [row] = await db
		.select({
			totalEnabledMcp: sql<number>`COUNT(*)`.as("total_enabled_mcp"),
			dueNow: sql<number>`SUM(CASE WHEN (
				${appCatalog.healthStatus} = 'unknown'
				OR ${lastCheckedAt} IS NULL
				OR (
					${appCatalog.healthStatus} IN ('requires_auth', 'blocked')
					AND ${lastCheckedAt} < ${gatedCutoff}
				)
				OR (
					${appCatalog.healthStatus} IN ('requires_auth', 'blocked')
					AND ${appCatalog.mcpToolCount} = 0
					AND ${appCatalog.mcpResourceCount} = 0
					AND ${appCatalog.mcpPromptCount} = 0
					AND (
						${lastScannedAt} IS NULL
						OR ${lastScannedAt} < ${standardCutoff}
					)
				)
				OR (
					${repeatedUnhealthyZeroInventory}
					AND ${lastCheckedAt} < ${gatedCutoff}
				)
				OR (
					${appCatalog.healthStatus} NOT IN ('requires_auth', 'blocked')
					AND NOT (${repeatedUnhealthyZeroInventory})
					AND ${lastCheckedAt} < ${standardCutoff}
				)
			) THEN 1 ELSE 0 END)`.as("due_now"),
			staleOver24h: sql<number>`SUM(CASE WHEN (
				${lastScannedAt} IS NULL
				OR ${lastScannedAt} < ${stale24hCutoff}
			) THEN 1 ELSE 0 END)`.as("stale_over_24h"),
			staleOver7d: sql<number>`SUM(CASE WHEN (
				${lastScannedAt} IS NULL
				OR ${lastScannedAt} < ${stale7dCutoff}
			) THEN 1 ELSE 0 END)`.as("stale_over_7d"),
			skippedRequiresAuth: sql<number>`SUM(CASE WHEN (
				${appCatalog.healthStatus} = 'requires_auth'
				AND (
					${lastScannedAt} IS NULL
					OR ${lastScannedAt} < ${standardCutoff}
				)
				AND NOT (
					${appCatalog.mcpToolCount} = 0
					AND ${appCatalog.mcpResourceCount} = 0
					AND ${appCatalog.mcpPromptCount} = 0
				)
				AND (
					${lastCheckedAt} IS NOT NULL
					AND ${lastCheckedAt} >= ${gatedCutoff}
				)
			) THEN 1 ELSE 0 END)`.as("skipped_requires_auth"),
			skippedBlocked: sql<number>`SUM(CASE WHEN (
				${appCatalog.healthStatus} = 'blocked'
				AND (
					${lastScannedAt} IS NULL
					OR ${lastScannedAt} < ${standardCutoff}
				)
				AND NOT (
					${appCatalog.mcpToolCount} = 0
					AND ${appCatalog.mcpResourceCount} = 0
					AND ${appCatalog.mcpPromptCount} = 0
				)
				AND (
					${lastCheckedAt} IS NOT NULL
					AND ${lastCheckedAt} >= ${gatedCutoff}
				)
			) THEN 1 ELSE 0 END)`.as("skipped_blocked"),
			blockedZeroToolCandidates: sql<number>`SUM(CASE WHEN (
				${appCatalog.healthStatus} = 'blocked'
				AND ${appCatalog.mcpToolCount} = 0
				AND ${appCatalog.mcpResourceCount} = 0
				AND ${appCatalog.mcpPromptCount} = 0
				AND COALESCE(${consecutiveFailures}, 0) >= 3
			) THEN 1 ELSE 0 END)`.as("blocked_zero_tool_candidates"),
			unhealthyZeroToolCandidates: sql<number>`SUM(CASE WHEN (
				${appCatalog.healthStatus} = 'unhealthy'
				AND ${appCatalog.mcpToolCount} = 0
				AND ${appCatalog.mcpResourceCount} = 0
				AND ${appCatalog.mcpPromptCount} = 0
				AND COALESCE(${consecutiveFailures}, 0) >= 3
			) THEN 1 ELSE 0 END)`.as("unhealthy_zero_tool_candidates"),
		})
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				sql`${appCatalog.mcpEndpointNormalized} IS NOT NULL`,
			),
		);

	return {
		totalEnabledMcp: Number(row?.totalEnabledMcp ?? 0),
		dueNow: Number(row?.dueNow ?? 0),
		staleOver24h: Number(row?.staleOver24h ?? 0),
		staleOver7d: Number(row?.staleOver7d ?? 0),
		skippedRequiresAuth: Number(row?.skippedRequiresAuth ?? 0),
		skippedBlocked: Number(row?.skippedBlocked ?? 0),
		blockedZeroToolCandidates: Number(row?.blockedZeroToolCandidates ?? 0),
		unhealthyZeroToolCandidates: Number(row?.unhealthyZeroToolCandidates ?? 0),
	};
}
