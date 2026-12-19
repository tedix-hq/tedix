import { and, type SQL, sql } from "drizzle-orm";
import type { DbClient as Database } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { appCatalog as schemaAppCatalog } from "../../schema/catalog";
import {
	catalogAlias,
	catalogInventorySql,
	catalogRunnableSql,
	catalogVendorKeySql,
} from "./vendor-variant-sql";

type CatalogVisibilityColumns = Pick<
	typeof schemaAppCatalog,
	"developerType" | "isDiscoverable" | "status" | "reviewStatus"
>;

export interface CatalogVisibilityOptions {
	/** Include untrusted/non-discoverable/disabled apps (admin only). */
	includeAll?: boolean;
	/** Include apps whose review_status is not RELEASED (admin only). */
	includeUnreleased?: boolean;
}

/** Literal booleans keep SQLite's partial-index proofs working under INDEXED BY. */
function boolLiteral(db: Database, value: boolean): SQL {
	if (coreStore(db) === "postgres") return value ? sql`true` : sql`false`;
	return value ? sql`1` : sql`0`;
}

/** The public catalog visibility filter used by list browsing. */
export function catalogVisibilityConditions(
	db: Database,
	table: CatalogVisibilityColumns,
	options: CatalogVisibilityOptions = {},
): SQL[] {
	const conditions: SQL[] = [];
	if (!options.includeAll) {
		// Fixed literals let SQLite match the public browse partial indexes.
		conditions.push(
			sql`${table.developerType} IN ('TRUSTED_PARTNER', 'OAI', 'THIRD_PARTY')`,
		);
		conditions.push(sql`${table.isDiscoverable} = ${boolLiteral(db, true)}`);
		conditions.push(sql`${table.status} = 'ENABLED'`);
	}
	if (!options.includeUnreleased) {
		conditions.push(sql`${table.reviewStatus} = 'RELEASED'`);
	}
	return conditions;
}

/**
 * A row is shadowed when it is non-runnable beside a runnable visible sibling,
 * has no inventory beside a stocked sibling, or is a stocked row that is not
 * its vendor's first card (plain slug first, then most stocked). A NULL vendor
 * key (no website or name) never matches.
 *
 * This scans the visible catalog with window functions, so public browsing
 * uses the precomputed flag maintained by `refreshCatalogShadowedVariants`.
 */
function shadowedCatalogIdsQuery(
	db: Database,
	options: CatalogVisibilityOptions = {},
) {
	const postgres = coreStore(db) === "postgres";
	const appCatalog = coreTable(db, schemaAppCatalog);
	const sibling = catalogAlias(db, appCatalog, "vendor_sibling");
	const key = catalogVendorKeySql(db, sibling);
	const inventory = catalogInventorySql(sibling);
	const runnable = sql`(CASE WHEN ${catalogRunnableSql(sibling)} THEN 1 ELSE 0 END)`;
	const stocked = sql`(CASE WHEN ${inventory} > 0 THEN 1 ELSE 0 END)`;
	// SQLite GLOB is NULL on a NULL slug and sorts before 0; Postgres ~ is
	// boolean, so NULLS FIRST keeps the same rank order.
	const slugPattern = postgres
		? sql`(${sibling.slug} ~ '-[0-9]')`
		: sql`(${sibling.slug} GLOB '*-[0-9]*')`;
	const grouped = db
		.select({
			id: sql<string>`${sibling.id}`.as("grouped_id"),
			runnable: sql<number>`${runnable}`.as("grouped_runnable"),
			stocked: sql<number>`${stocked}`.as("grouped_stocked"),
			groupRunnable:
				sql<number>`max(${runnable}) OVER (PARTITION BY ${key})`.as(
					"group_runnable",
				),
			groupStocked: sql<number>`max(${stocked}) OVER (PARTITION BY ${key})`.as(
				"group_stocked",
			),
			rank: sql<number>`row_number() OVER (PARTITION BY ${key} ORDER BY ${stocked} DESC, ${slugPattern} ASC${postgres ? sql` NULLS FIRST` : sql``}, ${inventory} DESC, ${sibling.id} ASC)`.as(
				"group_rank",
			),
		})
		.from(sibling)
		.where(
			and(
				sql`${key} IS NOT NULL`,
				...catalogVisibilityConditions(db, sibling, options),
			),
		)
		.as("vendor_grouped");
	return db
		.select({ id: grouped.id })
		.from(grouped)
		.where(
			sql`(${grouped.runnable} = 0 AND ${grouped.groupRunnable} = 1) OR (${grouped.stocked} = 0 AND ${grouped.groupStocked} = 1) OR (${grouped.stocked} = 1 AND ${grouped.rank} > 1)`,
		);
}

/**
 * List-filter condition: keep a row unless it is a shadowed vendor variant.
 *
 * Public visibility uses the precomputed `explore_shadowed` flag. When admin
 * options widen the sibling set, compute shadowing against that set instead.
 */
export function buildHideShadowedVariantsCondition(
	db: Database,
	options: CatalogVisibilityOptions = {},
): SQL {
	const appCatalog = coreTable(db, schemaAppCatalog);
	if (!options.includeAll && !options.includeUnreleased) {
		return sql`${appCatalog.exploreShadowed} = ${boolLiteral(db, false)}`;
	}
	return sql`${appCatalog.id} NOT IN ${shadowedCatalogIdsQuery(db, options)}`;
}
