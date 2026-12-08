/**
 * App Catalog Queries — Health history operations.
 * Split from catalog.ts (mechanical move; bodies unchanged).
 */

import { and, count, eq, gte, inArray, lt, min, sql } from "drizzle-orm";
import {
	appCatalogHealthHistory as schemaAppCatalogHealthHistory,
	type CatalogHealthHistory,
	type NewCatalogHealthHistory,
} from "../../schema/catalog";
import { coreTable } from "../../core-store/client";
import { archivedCatalogHealthHistory } from "../../schema/logs-db";
import { catalogHistoryPartitions } from "./history-archive";
import type { Database } from "./tool-source-policy";

// =============================================================================
// HEALTH HISTORY OPERATIONS
// =============================================================================

/**
 * Insert a health check record
 */
export async function insertCatalogHealthHistory(
	db: Database,
	record: Omit<NewCatalogHealthHistory, "id">,
): Promise<CatalogHealthHistory> {
	const id = crypto.randomUUID();
	const appCatalogHealthHistory = coreTable(db, schemaAppCatalogHealthHistory);

	await db.insert(appCatalogHealthHistory).values({
		id,
		...record,
	});

	const result = await db
		.select()
		.from(appCatalogHealthHistory)
		.where(eq(appCatalogHealthHistory.id, id))
		.limit(1);

	const created = result[0];
	if (!created)
		throw new Error(`Failed to create catalog health history entry: ${id}`);
	return created;
}

/**
 * Calculate uptime percentage from health history
 * Only counts checks that affect uptime (healthy, degraded, unhealthy)
 * Excludes: requires_auth, blocked, unsupported, unknown
 */
export async function calculateCatalogAppUptime(
	db: Database,
	catalogAppId: string,
	days: number = 30,
): Promise<number | null> {
	const appCatalogHealthHistory = coreTable(db, schemaAppCatalogHealthHistory);
	const conditions = [
		eq(appCatalogHealthHistory.catalogAppId, catalogAppId),
		inArray(appCatalogHealthHistory.status, [
			"healthy",
			"degraded",
			"unhealthy",
		]),
	];
	if (days) {
		const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
		conditions.push(
			gte(appCatalogHealthHistory.checkedAt, cutoff.toISOString()),
		);
	}

	const [totals] = await db
		.select({
			eligibleChecks: count().as("eligible_checks"),
			upChecks:
				sql<number>`count(case when ${appCatalogHealthHistory.status} in ('healthy', 'degraded') then 1 end)`.as(
					"up_checks",
				),
		})
		.from(appCatalogHealthHistory)
		.where(and(...conditions));

	let eligibleChecks = Number(totals?.eligibleChecks ?? 0);
	let upChecks = Number(totals?.upChecks ?? 0);

	// Core keeps a time suffix of each app's history (older rows are removed by
	// age only), so a copied row older than core's oldest row is not in core.
	// Counting only those avoids double counting while a copy overlaps core.
	const partitions = catalogHistoryPartitions(db);
	if (partitions.length) {
		const [oldest] = await db
			.select({
				checkedAt: min(appCatalogHealthHistory.checkedAt).as("oldest"),
			})
			.from(appCatalogHealthHistory)
			.where(eq(appCatalogHealthHistory.catalogAppId, catalogAppId));
		const archive = archivedCatalogHealthHistory;
		const archiveConditions = [
			eq(archive.catalogAppId, catalogAppId),
			inArray(archive.status, ["healthy", "degraded", "unhealthy"]),
		];
		if (days) {
			const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
			archiveConditions.push(gte(archive.checkedAt, cutoff.toISOString()));
		}
		if (oldest?.checkedAt)
			archiveConditions.push(lt(archive.checkedAt, oldest.checkedAt));
		// A check id lives in one partition: the copy skips ids a historical
		// partition already holds, so per-partition counts do not overlap.
		for (const store of partitions) {
			const [archived] = await store
				.select({
					eligibleChecks: count().as("eligible_checks"),
					upChecks:
						sql<number>`count(case when ${archive.status} in ('healthy', 'degraded') then 1 end)`.as(
							"up_checks",
						),
				})
				.from(archive)
				.where(and(...archiveConditions));
			eligibleChecks += Number(archived?.eligibleChecks ?? 0);
			upChecks += Number(archived?.upChecks ?? 0);
		}
	}

	if (eligibleChecks === 0) return null;
	return (upChecks / eligibleChecks) * 100;
}
