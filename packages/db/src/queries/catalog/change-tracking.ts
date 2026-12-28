/**
 * App Catalog Queries — Catalog change tracking.
 * Split from catalog.ts (mechanical move; bodies unchanged).
 */

import { and, desc, eq } from "drizzle-orm";
import type { DbQueryClient as Database } from "../../query-client";
import { appCatalogChanges } from "../../schema-pg/tables/app-catalog";

type NewAppCatalogChange = typeof appCatalogChanges.$inferInsert;

// =============================================================================
// CATALOG CHANGE TRACKING
// =============================================================================

export async function recordCatalogChange(
	db: Database,
	change: NewAppCatalogChange,
) {
	const rows = await db.insert(appCatalogChanges).values(change).returning();
	return rows[0];
}

/**
 * Record multiple catalog changes
 */
export async function recordCatalogChanges(
	db: Database,
	changes: NewAppCatalogChange[],
) {
	if (changes.length === 0) return [];
	return db.insert(appCatalogChanges).values(changes).returning();
}

/**
 * Get changes for a specific catalog app
 */
export async function getCatalogAppChanges(
	db: Database,
	catalogAppId: string,
	limit = 50,
) {
	return db
		.select()
		.from(appCatalogChanges)
		.where(eq(appCatalogChanges.catalogAppId, catalogAppId))
		.orderBy(desc(appCatalogChanges.detectedAt))
		.limit(limit);
}

/**
 * Get recent changes across all apps
 */
export async function getRecentCatalogChanges(
	db: Database,
	options: { limit?: number; changeType?: string } = {},
) {
	const { limit: lim = 100, changeType } = options;

	const conditions = [];
	if (changeType) {
		conditions.push(
			eq(
				appCatalogChanges.changeType,
				changeType as NewAppCatalogChange["changeType"],
			),
		);
	}

	return db
		.select()
		.from(appCatalogChanges)
		.where(conditions.length > 0 ? and(...conditions) : undefined)
		.orderBy(desc(appCatalogChanges.detectedAt))
		.limit(lim);
}
