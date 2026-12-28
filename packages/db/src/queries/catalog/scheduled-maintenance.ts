/**
 * App Catalog Queries — Catalog maintenance (scheduled handler).
 * Split from catalog.ts (mechanical move; bodies unchanged).
 */

import {
	and,
	asc,
	desc,
	eq,
	gt,
	gte,
	inArray,
	not,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import { pgTextArray } from "../../core-store/pg-sql";
import { appCatalog } from "../../schema-pg/tables/access";
import { getAffectedRows } from "../../utils/d1-result";
import { catalogNow } from "./clock";
import type { DbClient as Database } from "../../client";

const lastCheckedAt = sql`${appCatalog.healthData} #>> '{"lastCheckedAt"}'::text[]`;
const lastScannedAt = sql`${appCatalog.mcpMetadata} #>> '{"lastScannedAt"}'::text[]`;
const consecutiveFailures = sql`CASE WHEN jsonb_typeof(${appCatalog.healthData} #> '{"consecutiveFailures"}'::text[]) = 'number' THEN (${appCatalog.healthData} #>> '{"consecutiveFailures"}'::text[])::numeric END`;

/** `healthData.lastCheckedAt` older than `days` days. */
function staleHealthCheck(days: number): SQL {
	return sql`(${lastCheckedAt})::timestamptz < (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - ${days} * interval '1 day'`;
}

/** `lastSyncedAt` older than `days` days, in its UTC text form. */
function staleLastSynced(days: number): SQL {
	return sql`${appCatalog.lastSyncedAt} < to_char((CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - ${days} * interval '1 day', 'YYYY-MM-DD HH24:MI:SS')`;
}

// =============================================================================
// CATALOG MAINTENANCE (Scheduled Handler)
// =============================================================================

/**
 * Count discoverable apps that have been unhealthy for more than the given number of days.
 * Uses the health check timestamp stored by the catalog scanner.
 * Used by the scheduled cron to detect stale unhealthy apps.
 */
export async function getStaleUnhealthyAppCount(
	db: Database,
	days = 14,
): Promise<number> {
	const row = await db
		.select({
			staleCount: sql<number>`COUNT(*)`,
		})
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.healthStatus, "unhealthy"),
				staleHealthCheck(days),
				eq(appCatalog.isDiscoverable, true),
			),
		)
		.then((rows) => rows[0]);

	return Number(row?.staleCount ?? 0);
}

/**
 * Auto-hide apps that have been unhealthy for more than the given number of days.
 * Uses the health check timestamp stored by the catalog scanner.
 * Sets `is_discoverable = 0`. Returns the number of apps hidden.
 */
export async function autoHideUnhealthyCatalogApps(
	db: Database,
	days = 30,
): Promise<number> {
	const result = await db
		.update(appCatalog)
		// Visibility flip is a state change, and the sibling policy-timer write in
		// this same cron block (autoDisableDeadMcpCatalogApps) already bumps. The
		// selection predicate never reads updatedAt and the write clears its own
		// guard, so this fires at most once per app.
		.set({ isDiscoverable: false, updatedAt: catalogNow() })
		.where(
			and(
				eq(appCatalog.healthStatus, "unhealthy"),
				staleHealthCheck(days),
				eq(appCatalog.isDiscoverable, true),
			),
		);

	return getAffectedRows(result);
}

/**
 * Disable MCP catalog rows that repeatedly scan as dead and have no usable MCP
 * surface. These rows should not stay installable: they have no tools,
 * resources, or prompts, and repeated scan failures show there is nothing a
 * user can currently connect to.
 */
export async function autoDisableDeadMcpCatalogApps(
	db: Database,
	options: {
		minConsecutiveFailures?: number;
		minLastScanAgeHours?: number;
		limit?: number;
	} = {},
): Promise<{ disabled: number; appIds: string[] }> {
	const {
		minConsecutiveFailures = 3,
		minLastScanAgeHours = 24,
		limit = 100,
	} = options;
	const cutoff = new Date(
		Date.now() - minLastScanAgeHours * 60 * 60 * 1000,
	).toISOString();

	const candidates = await db
		.select({ id: appCatalog.id })
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				sql`${appCatalog.mcpEndpointNormalized} IS NOT NULL`,
				inArray(appCatalog.healthStatus, ["blocked", "unhealthy"]),
				eq(appCatalog.mcpToolCount, 0),
				eq(appCatalog.mcpResourceCount, 0),
				eq(appCatalog.mcpPromptCount, 0),
				sql`COALESCE(${consecutiveFailures}, 0) >= ${minConsecutiveFailures}`,
				or(sql`${lastScannedAt} IS NULL`, sql`${lastScannedAt} < ${cutoff}`),
			),
		)
		.orderBy(desc(sql`COALESCE(${consecutiveFailures}, 0)`), asc(lastScannedAt))
		.limit(limit);

	const appIds = candidates.map((candidate) => candidate.id);
	if (appIds.length === 0) {
		return { disabled: 0, appIds: [] };
	}

	const result = await db
		.update(appCatalog)
		.set({
			status: "DISABLED",
			isDiscoverable: false,
			updatedAt: catalogNow(),
		})
		.where(sql`${appCatalog.id} = ANY(${pgTextArray(appIds)}::text[])`);

	return {
		disabled: getAffectedRows(result),
		appIds,
	};
}

/**
 * Keep manual store listings and apps the scanner cannot authenticate to enabled.
 * Return skipped counts for the retention cron alongside the number delisted.
 */
export async function autoDelistStaleCatalogAppsWithStats(
	db: Database,
	days = 21,
	options: { keepManual?: boolean; keepAuthGated?: boolean } = {},
): Promise<{ delisted: number; skippedProtected: number }> {
	const { keepManual = true, keepAuthGated = true } = options;
	const authTypeOverlap = sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(${appCatalog.authTypes}) AS auth_type(value) WHERE auth_type.value IN ('OAUTH', 'API_KEY'))`;
	const protection = or(
		keepManual
			? sql`EXISTS (SELECT 1 FROM catalog.app_catalog_store_listings WHERE catalog_app_id = ${appCatalog.id} AND source = 'manual')`
			: undefined,
		keepAuthGated
			? or(
					eq(sql`coalesce(${appCatalog.healthStatus}, '')`, "requires_auth"),
					and(
						authTypeOverlap,
						sql`${appCatalog.scanAuthHeaders} IS NULL`,
						sql`${appCatalog.scanConnectionId} IS NULL`,
					),
				)
			: undefined,
	);
	const staleEnabled = () =>
		and(staleLastSynced(days), eq(appCatalog.status, "ENABLED"));

	let skippedProtected = 0;
	if (protection) {
		const row = await db
			.select({ skipped: sql<number>`COUNT(*)` })
			.from(appCatalog)
			.where(and(staleEnabled(), protection))
			.then((rows) => rows[0]);
		skippedProtected = Number(row?.skipped ?? 0);
	}

	const result = await db
		.update(appCatalog)
		// Lifecycle status transition — the clearest "this catalog record changed"
		// of the three maintenance writes. Cannot poison the API staleness signal,
		// which reads `lastSyncedAt ?? updatedAt`, and lastSyncedAt is non-null by
		// construction for a delist candidate.
		.set({
			status: "DELISTED",
			isDiscoverable: false,
			updatedAt: catalogNow(),
		})
		.where(and(staleEnabled(), protection ? not(protection) : undefined));

	return { delisted: getAffectedRows(result), skippedProtected };
}

/**
 * Get catalog-wide aggregate stats (total, MCP count, enabled count).
 * Used by catalog sync workflow for before/after changelog diffs.
 */
export async function getCatalogSnapshotStats(
	db: Database,
): Promise<{ total: number; mcpCount: number; enabledCount: number }> {
	const row = await db
		.select({
			total: sql<number>`COUNT(*)`,
			mcpCount: sql<number>`COUNT(CASE WHEN connector_type = 'MCP' THEN 1 END)`,
			enabledCount: sql<number>`COUNT(CASE WHEN status = 'ENABLED' THEN 1 END)`,
		})
		.from(appCatalog)
		.then((rows) => rows[0]);

	return row
		? {
				total: Number(row.total),
				mcpCount: Number(row.mcpCount),
				enabledCount: Number(row.enabledCount),
			}
		: { total: 0, mcpCount: 0, enabledCount: 0 };
}

/**
 * List one deterministic page of enabled catalog apps for vector index sync.
 * Pagination stays in the query owner so Workflow steps can keep each remote
 * AI Search upload batch bounded without loading the full catalog into memory.
 */
export async function listEnabledCatalogAppsForVectorSync(
	db: Database,
	options: {
		limit: number;
		afterId?: string;
		/** Only apps written at or after this `datetime('now')` style time. */
		updatedSince?: string;
	},
) {
	return db
		.select({
			id: appCatalog.id,
			slug: appCatalog.slug,
			name: appCatalog.name,
			description: appCatalog.description,
			modelDescription: appCatalog.modelDescription,
			developer: appCatalog.developer,
			category: appCatalog.category,
			categories: appCatalog.categories,
			keywordsForDiscovery: appCatalog.keywordsForDiscovery,
			keywordsForTriggering: appCatalog.keywordsForTriggering,
			seoDescription: appCatalog.seoDescription,
			healthStatus: appCatalog.healthStatus,
			mcpToolCount: appCatalog.mcpToolCount,
			mcpEndpointNormalized: appCatalog.mcpEndpointNormalized,
			connectorType: appCatalog.connectorType,
			hasWrites: appCatalog.hasWrites,
			hasInteractive: appCatalog.hasInteractive,
		})
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				options.afterId ? gt(appCatalog.id, options.afterId) : undefined,
				options.updatedSince
					? gte(appCatalog.updatedAt, options.updatedSince)
					: undefined,
			),
		)
		.orderBy(asc(appCatalog.id))
		.limit(options.limit);
}
