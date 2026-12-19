/**
 * App Catalog Queries — Catalog health summary and quality scorecard.
 */

import { count, type SQL, sql } from "drizzle-orm";
import { coreStore, jsonRead } from "../../core-store/dialect";
import { prefixedColumns } from "../../utils/select";
import {
	type CatalogScanBacklogSummary,
	getCatalogScanBacklogSummary,
	isTedixOwnedMcpEndpoint,
} from "./catalog-scan-backlog";
import { catalogTables } from "./catalog-tables";
import type { DbClient as Database } from "../../client";

const TEDIX_OWNED_PROTOCOL_SAMPLE_LIMIT = 25;

/**
 * Get health status summary for catalog
 */
export async function getCatalogHealthSummary(db: Database): Promise<{
	total: number;
	healthy: number;
	degraded: number;
	unhealthy: number;
	requiresAuth: number;
	blocked: number;
	unsupported: number;
	unknown: number;
	qualityScorecard: CatalogQualityScorecard;
	protocolInventory: {
		modern2026: number;
		unknown: number;
		freshWithin24h: { modern2026: number; unknown: number };
		staleOrUnscanned: number;
		enabled: {
			total: number;
			modern2026: number;
			unknown: number;
			freshWithin24h: { modern2026: number; unknown: number };
			staleOrUnscanned: number;
		};
		tedixOwned: {
			total: number;
			modern2026: number;
			unknown: number;
			freshWithin24h: { modern2026: number; unknown: number };
			staleOrUnscanned: number;
			apps: Array<{
				slug: string;
				endpoint: string;
				protocolVersion: string | null;
				protocolEra: "modern_2026" | "unknown";
				healthStatus: string | null;
				protocolObservedAt: string | null;
			}>;
			appsTruncated: boolean;
		};
	};
	scanBacklog: CatalogScanBacklogSummary;
}> {
	const { appCatalog } = catalogTables(db);
	const columns = prefixedColumns(appCatalog, "catalog");
	const [result, protocolRows, scanBacklog] = await Promise.all([
		db
			.select({
				status: columns.healthStatus,
				count: count(),
			})
			.from(
				coreStore(db) === "d1"
					? sql`${appCatalog} INDEXED BY app_catalog_mcp_endpoint_idx`
					: appCatalog,
			)
			.where(sql`${appCatalog.mcpEndpointNormalized} IS NOT NULL`)
			.groupBy(appCatalog.healthStatus),
		db
			.select({
				slug: columns.slug,
				mcpEndpointNormalized: columns.mcpEndpointNormalized,
				protocolVersion: columns.protocolVersion,
				healthStatus: columns.healthStatus,
				status: columns.status,
				transportUsed: (
					jsonRead(db, appCatalog.healthData, ["transportUsed"]) as SQL<
						string | null
					>
				).as("catalog_health_transport_used"),
				protocolObservedAt: (
					jsonRead(db, appCatalog.mcpMetadata, ["protocolObservedAt"]) as SQL<
						string | null
					>
				).as("catalog_mcp_protocol_observed_at"),
			})
			.from(
				coreStore(db) === "d1"
					? sql`${appCatalog} INDEXED BY app_catalog_mcp_endpoint_idx`
					: appCatalog,
			)
			.where(sql`${appCatalog.mcpEndpointNormalized} IS NOT NULL`),
		getCatalogScanBacklogSummary(db),
	]);
	const protocolInventory = {
		modern2026: 0,
		unknown: 0,
		freshWithin24h: { modern2026: 0, unknown: 0 },
		tedixOwned: {
			total: 0,
			modern2026: 0,
			unknown: 0,
			freshWithin24h: { modern2026: 0, unknown: 0 },
			staleOrUnscanned: 0,
			apps: [] as Array<{
				slug: string;
				endpoint: string;
				protocolVersion: string | null;
				protocolEra: "modern_2026" | "unknown";
				healthStatus: string | null;
				protocolObservedAt: string | null;
			}>,
			appsTruncated: false,
		},
		staleOrUnscanned: 0,
		enabled: {
			total: 0,
			modern2026: 0,
			unknown: 0,
			freshWithin24h: { modern2026: 0, unknown: 0 },
			staleOrUnscanned: 0,
		},
	};
	const freshCutoff = Date.now() - 24 * 60 * 60 * 1000;
	for (const row of protocolRows) {
		// Anything not confirmed as the 2026-07-28 revision counts as unknown.
		const protocolEra =
			row.transportUsed !== "sse" && row.protocolVersion === "2026-07-28"
				? "modern2026"
				: "unknown";
		protocolInventory[protocolEra]++;
		const protocolObservedAt = row.protocolObservedAt;
		if (protocolObservedAt && Date.parse(protocolObservedAt) >= freshCutoff) {
			protocolInventory.freshWithin24h[protocolEra]++;
		} else {
			protocolInventory.staleOrUnscanned++;
		}
		if (row.status === "ENABLED") {
			protocolInventory.enabled.total++;
			protocolInventory.enabled[protocolEra]++;
			if (protocolObservedAt && Date.parse(protocolObservedAt) >= freshCutoff) {
				protocolInventory.enabled.freshWithin24h[protocolEra]++;
			} else {
				protocolInventory.enabled.staleOrUnscanned++;
			}
		}
		if (
			row.status === "ENABLED" &&
			row.slug &&
			isTedixOwnedMcpEndpoint(row.mcpEndpointNormalized)
		) {
			protocolInventory.tedixOwned.total++;
			protocolInventory.tedixOwned[protocolEra]++;
			if (protocolObservedAt && Date.parse(protocolObservedAt) >= freshCutoff) {
				protocolInventory.tedixOwned.freshWithin24h[protocolEra]++;
			} else {
				protocolInventory.tedixOwned.staleOrUnscanned++;
			}
			protocolInventory.tedixOwned.apps.push({
				slug: row.slug,
				endpoint: row.mcpEndpointNormalized,
				protocolVersion: row.protocolVersion,
				protocolEra: protocolEra === "modern2026" ? "modern_2026" : "unknown",
				healthStatus: row.healthStatus,
				protocolObservedAt: protocolObservedAt ?? null,
			});
		}
	}
	protocolInventory.tedixOwned.apps.sort((a, b) => {
		const aCheckedAt = a.protocolObservedAt
			? Date.parse(a.protocolObservedAt)
			: 0;
		const bCheckedAt = b.protocolObservedAt
			? Date.parse(b.protocolObservedAt)
			: 0;
		return bCheckedAt - aCheckedAt || a.slug.localeCompare(b.slug);
	});
	protocolInventory.tedixOwned.appsTruncated =
		protocolInventory.tedixOwned.apps.length >
		TEDIX_OWNED_PROTOCOL_SAMPLE_LIMIT;
	protocolInventory.tedixOwned.apps = protocolInventory.tedixOwned.apps.slice(
		0,
		TEDIX_OWNED_PROTOCOL_SAMPLE_LIMIT,
	);

	const summary = {
		total: 0,
		healthy: 0,
		degraded: 0,
		unhealthy: 0,
		requiresAuth: 0,
		blocked: 0,
		unsupported: 0,
		unknown: 0,
		protocolInventory,
		scanBacklog,
	};

	for (const row of result) {
		summary.total += row.count;
		switch (row.status) {
			case "healthy":
				summary.healthy = row.count;
				break;
			case "degraded":
				summary.degraded = row.count;
				break;
			case "unhealthy":
				summary.unhealthy = row.count;
				break;
			case "requires_auth":
				summary.requiresAuth = row.count;
				break;
			case "blocked":
				summary.blocked = row.count;
				break;
			case "unsupported":
				summary.unsupported = row.count;
				break;
			default:
				summary.unknown += row.count;
				break;
		}
	}
	return {
		...summary,
		qualityScorecard: buildCatalogQualityScorecard(summary),
	};
}

export type CatalogQualityScorecard = {
	version: "catalog_quality_v1";
	score: number;
	grade: "healthy" | "needs_attention" | "critical";
	measuredAt: string;
	dimensions: {
		healthClassifiedPercent: number;
		freshProtocolPercent: number;
		backlogClearPercent: number;
	};
	remediation: Array<{
		key: "scan_backlog" | "unhealthy_inventory" | "protocol_freshness";
		severity: "warning" | "critical";
		count: number;
		action: string;
	}>;
};

/**
 * Turns persisted catalog observations into an operator scorecard. This is
 * deliberately advisory: it names the next safe workflow class but never
 * starts a broad source sync as a side effect of a read.
 */
function buildCatalogQualityScorecard(summary: {
	total: number;
	unknown: number;
	healthy: number;
	unhealthy: number;
	protocolInventory: {
		enabled: { total: number; staleOrUnscanned: number };
	};
	scanBacklog: CatalogScanBacklogSummary;
}): CatalogQualityScorecard {
	const percent = (numerator: number, denominator: number) =>
		denominator === 0 ? 100 : Math.round((numerator / denominator) * 100);
	const healthClassifiedPercent = percent(
		summary.total - summary.unknown,
		summary.total,
	);
	const freshProtocolPercent = percent(
		summary.protocolInventory.enabled.total -
			summary.protocolInventory.enabled.staleOrUnscanned,
		summary.protocolInventory.enabled.total,
	);
	const backlogClearPercent = percent(
		summary.scanBacklog.totalEnabledMcp - summary.scanBacklog.dueNow,
		summary.scanBacklog.totalEnabledMcp,
	);
	const score = Math.round(
		healthClassifiedPercent * 0.25 +
			freshProtocolPercent * 0.4 +
			backlogClearPercent * 0.35,
	);
	const remediation: CatalogQualityScorecard["remediation"] = [];
	if (summary.scanBacklog.dueNow > 0) {
		remediation.push({
			key: "scan_backlog",
			severity: summary.scanBacklog.dueNow > 500 ? "critical" : "warning",
			count: summary.scanBacklog.dueNow,
			action: "Run bounded MCP scan batches; do not start a full source sync.",
		});
	}
	if (summary.unhealthy > 0) {
		remediation.push({
			key: "unhealthy_inventory",
			severity: summary.unhealthy > 500 ? "critical" : "warning",
			count: summary.unhealthy,
			action:
				"Prioritize active-provider and zero-tool unhealthy candidates for review.",
		});
	}
	if (summary.protocolInventory.enabled.staleOrUnscanned > 0) {
		remediation.push({
			key: "protocol_freshness",
			severity:
				summary.protocolInventory.enabled.staleOrUnscanned > 500
					? "critical"
					: "warning",
			count: summary.protocolInventory.enabled.staleOrUnscanned,
			action:
				"Refresh protocol observations through bounded scans before migration decisions.",
		});
	}
	return {
		version: "catalog_quality_v1",
		score,
		grade:
			score >= 85 ? "healthy" : score >= 60 ? "needs_attention" : "critical",
		measuredAt: new Date().toISOString(),
		dimensions: {
			healthClassifiedPercent,
			freshProtocolPercent,
			backlogClearPercent,
		},
		remediation,
	};
}
