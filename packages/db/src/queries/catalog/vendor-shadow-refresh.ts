import { and, eq, exists, gt, inArray, or, sql } from "drizzle-orm";
import type { DbClient as Database } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { appCatalog as schemaAppCatalog } from "../../schema/catalog";
import { catalogVisibilityConditions } from "./catalog-visibility";
import {
	catalogAlias,
	catalogInventorySql,
	catalogRunnableSql,
	catalogVendorKeySql,
} from "./vendor-variant-sql";

const REFRESH_PAGE_SIZE = 80;

export interface RefreshCatalogShadowedVariantsResult {
	/** Rows newly flagged as shadowed. */
	flagged: number;
	/** Rows whose shadowed flag was cleared. */
	cleared: number;
}

/**
 * Store fresh vendor keys, then update shadowed flags for public visibility.
 * Only changed values are written. Neither update touches `updated_at`
 * because both values are derived list state.
 */
function buildRefreshCatalogShadowedVariantsStatements(
	db: Database,
	catalogAppIds: string[],
) {
	if (catalogAppIds.length > REFRESH_PAGE_SIZE) {
		throw new Error("Catalog shadow refresh exceeds its 80-row page");
	}
	const postgres = coreStore(db) === "postgres";
	const appCatalog = coreTable(db, schemaAppCatalog);
	// bound-params: the guard caps IDs at 80; flag/clear add two booleans (82 total).
	const scope = inArray(appCatalog.id, catalogAppIds);
	const vendorKey = catalogVendorKeySql(db, appCatalog);
	const keys = db
		.update(appCatalog)
		.set({ vendorKey })
		.where(
			and(
				scope,
				postgres
					? sql`${appCatalog.vendorKey} IS DISTINCT FROM ${vendorKey}`
					: sql`${appCatalog.vendorKey} IS NOT ${vendorKey}`,
			),
		);
	const sibling = catalogAlias(db, appCatalog, "vendor_sibling");
	const inventory = catalogInventorySql(appCatalog);
	const siblingInventory = catalogInventorySql(sibling);
	// SQLite orders NULL before false for the nullable slug's GLOB result.
	const slugRank = postgres
		? sql`coalesce((${appCatalog.slug} ~ '-[0-9]')::int, -1)`
		: sql`coalesce(${appCatalog.slug} GLOB '*-[0-9]*', -1)`;
	const siblingSlugRank = postgres
		? sql`coalesce((${sibling.slug} ~ '-[0-9]')::int, -1)`
		: sql`coalesce(${sibling.slug} GLOB '*-[0-9]*', -1)`;
	// The old two window scans read 393k rows for a 12k-row catalog. Seek only
	// this row's vendor group and stop at the first sibling that outranks it.
	const visible = and(...catalogVisibilityConditions(db, appCatalog));
	const outranks = exists(
		db
			.select({ present: sql`1` })
			.from(
				postgres
					? sibling
					: sql`${appCatalog} AS "vendor_sibling" INDEXED BY app_catalog_vendor_key_idx`,
			)
			.where(
				and(
					eq(sibling.vendorKey, appCatalog.vendorKey),
					...catalogVisibilityConditions(db, sibling),
					sql`(
						(NOT ${catalogRunnableSql(appCatalog)} AND ${catalogRunnableSql(sibling)})
						OR (${inventory} <= 0 AND ${siblingInventory} > 0)
						OR (${inventory} > 0 AND ${siblingInventory} > 0 AND (
							${siblingSlugRank} < ${slugRank}
							OR (${siblingSlugRank} = ${slugRank} AND (
								${siblingInventory} > ${inventory}
								OR (${siblingInventory} = ${inventory} AND ${sibling.id} < ${appCatalog.id})
							))
						))
					)`,
				),
			),
	);
	const shadowed = postgres
		? sql`coalesce((${visible}), false) AND ${outranks}`
		: sql`coalesce((${visible}), 0) AND ${outranks}`;
	const flag = db
		.update(appCatalog)
		.set({ exploreShadowed: true })
		.where(
			and(scope, eq(appCatalog.exploreShadowed, false), sql`(${shadowed})`),
		)
		.returning({ id: appCatalog.id });
	const clear = db
		.update(appCatalog)
		.set({ exploreShadowed: false })
		.where(
			and(scope, eq(appCatalog.exploreShadowed, true), sql`NOT (${shadowed})`),
		)
		.returning({ id: appCatalog.id });
	return [keys, flag, clear] as const;
}

type ShadowRefreshPhase = "keys" | "flags";

async function writeShadowRefreshPage(
	db: Database,
	ids: string[],
	phase: ShadowRefreshPhase,
	result: RefreshCatalogShadowedVariantsResult,
) {
	const [keys, flag, clear] = buildRefreshCatalogShadowedVariantsStatements(
		db,
		ids,
	);
	if (phase === "keys") {
		await db.batch([keys]);
	} else {
		const [flagged, cleared] = await db.batch([flag, clear]);
		result.flagged += flagged.length;
		result.cleared += cleared.length;
	}
	await new Promise((resolve) => setTimeout(resolve, 250));
}

/** Run a bounded part of one pass so workflows can checkpoint the cursor. */
export async function refreshCatalogShadowedVariantChunk(
	db: Database,
	phase: ShadowRefreshPhase,
	afterId: string,
) {
	const appCatalog = coreTable(db, schemaAppCatalog);
	const result = { flagged: 0, cleared: 0 };
	for (let page = 0; page < 8; page++) {
		const rows = await db
			.select({ id: appCatalog.id })
			.from(appCatalog)
			.where(gt(appCatalog.id, afterId))
			.orderBy(appCatalog.id)
			.limit(REFRESH_PAGE_SIZE);
		if (rows.length === 0) return { ...result, nextAfterId: null };
		await writeShadowRefreshPage(
			db,
			rows.map((row) => row.id),
			phase,
			result,
		);
		afterId = rows[rows.length - 1]!.id;
		if (rows.length < REFRESH_PAGE_SIZE)
			return { ...result, nextAfterId: null };
	}
	return { ...result, nextAfterId: afterId };
}

/** Full refresh for scheduled maintenance. */
export async function refreshCatalogShadowedVariants(
	db: Database,
): Promise<RefreshCatalogShadowedVariantsResult> {
	const result = { flagged: 0, cleared: 0 };
	// Refresh every key before any flags: a sibling can lie on a later page.
	for (const phase of ["keys", "flags"] as const) {
		let afterId: string | null = "";
		while (afterId !== null) {
			const chunk = await refreshCatalogShadowedVariantChunk(
				db,
				phase,
				afterId,
			);
			afterId = chunk.nextAfterId;
			result.flagged += chunk.flagged;
			result.cleared += chunk.cleared;
		}
	}
	return result;
}

async function findVendorGroupPages(db: Database, catalogAppIds: string[]) {
	if (catalogAppIds.length === 0) return [];
	if (catalogAppIds.length > 5)
		throw new Error("Catalog vendor refresh supports at most five anchors");
	const appCatalog = coreTable(db, schemaAppCatalog);
	// bound-params: at most five guarded IDs plus ten old/fresh vendor keys.
	const anchorScope = inArray(appCatalog.id, catalogAppIds);
	const anchors = await db
		.select({
			key: appCatalog.vendorKey,
			freshKey: catalogVendorKeySql(db, appCatalog).as("fresh_key"),
		})
		.from(appCatalog)
		.where(anchorScope);
	const vendorKeys = [
		...new Set(anchors.flatMap((row) => [row.key, row.freshKey])),
	].filter((key): key is string => typeof key === "string");
	const rows = await db
		.select({ id: appCatalog.id })
		.from(appCatalog)
		.where(
			vendorKeys.length > 0
				? or(anchorScope, inArray(appCatalog.vendorKey, vendorKeys))
				: anchorScope,
		);
	const pages: string[][] = [];
	for (let offset = 0; offset < rows.length; offset += REFRESH_PAGE_SIZE) {
		pages.push(
			rows.slice(offset, offset + REFRESH_PAGE_SIZE).map((row) => row.id),
		);
	}
	return pages;
}

/** Refresh scanned apps and their siblings after their inventory writes. */
export async function refreshCatalogShadowedVariantsForApps(
	db: Database,
	catalogAppIds: string[],
): Promise<RefreshCatalogShadowedVariantsResult> {
	const pages = await findVendorGroupPages(db, catalogAppIds);
	const result = { flagged: 0, cleared: 0 };
	for (const phase of ["keys", "flags"] as const) {
		for (const ids of pages)
			await writeShadowRefreshPage(db, ids, phase, result);
	}
	return result;
}

/** Capture affected siblings before a merge can delete their anchor row. */
export async function buildRefreshCatalogVendorGroupsStatements(
	db: Database,
	catalogAppIds: string[],
) {
	if (catalogAppIds.length > 2) {
		throw new Error("Catalog vendor refresh supports at most two anchors");
	}
	const pages = (await findVendorGroupPages(db, catalogAppIds)).map((ids) =>
		buildRefreshCatalogShadowedVariantsStatements(db, ids),
	);
	return [
		...pages.map(([keys]) => keys),
		...pages.flatMap(([, flag, clear]) => [flag, clear]),
	];
}
