/**
 * App Catalog Queries — List apps.
 * Split from catalog.ts (mechanical move; bodies unchanged).
 */

import {
	getCatalogCategoryAliases,
	normalizeCatalogCategory,
} from "@tedix/api-contract/utils/catalog-categories";
import {
	and,
	asc,
	count,
	desc,
	eq,
	inArray,
	isNull,
	ne,
	or,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import {
	type CatalogApp,
	type CatalogStoreListing,
	type Category,
	type ConnectorType,
	type DeveloperType,
	type HealthStatus,
	type Source,
} from "../../schema/catalog";
import { apps as schemaApps } from "../../schema/apps";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import { chunkForBoundParams } from "../../utils/batch";
import { prefixedColumns } from "../../utils/select";
import { catalogTables } from "./catalog-tables";
import { catalogFeedKey } from "./sync-logs";
import type { Database } from "./tool-source-policy";
import {
	buildHideShadowedVariantsCondition,
	catalogVisibilityConditions,
} from "./vendor-variants";

// =============================================================================
// LIST APPS
// =============================================================================

export interface ListCatalogAppsOptions {
	search?: string;
	/** AI Search candidates to union with lexical matches and blend into relevance. */
	semanticMatches?: ReadonlyArray<{ id: string; score: number }>;
	category?: string;
	connectorType?: string;
	developerType?: string;
	source?: Source;
	hasInteractive?: boolean;
	hasWrites?: boolean;
	healthStatus?: string;
	region?: string;
	/** Filter by tag in the categories JSON array */
	tag?: string;
	sortBy?:
		| "sourceCreatedAt"
		| "updatedAt"
		| "lastSyncedAt"
		| "name"
		| "relevance";
	sortDir?: "asc" | "desc";
	limit?: number;
	offset?: number;
	/** If true, includes untrusted/non-discoverable apps (admin only) */
	includeAll?: boolean;
	/** If true, includes apps with review_status != RELEASED (admin only) */
	includeUnreleased?: boolean;
	/**
	 * If true, omits non-runnable rows (listing-only, store-brokered, no MCP
	 * endpoint) that have a runnable, visible same-vendor sibling. Their detail
	 * pages stay resolvable by slug. Public listings read the precomputed
	 * `exploreShadowed` flag; admin listings compute it live.
	 */
	hideShadowedVariants?: boolean;
}

export function canonicalCatalogCategory(
	category: string | null | undefined,
): Category | null {
	return normalizeCatalogCategory(category) as Category | null;
}

function catalogCategoryFilterValues(category: string): Category[] {
	return getCatalogCategoryAliases(category) as Category[];
}

/**
 * SQLite LOWER() folds ASCII only. On Postgres, lower() under the "C" collation
 * folds the same letters; translate() did too, but cost about 40 times as much
 * on long descriptions (Work d73a062b).
 */
function lowerLike(db: Database, expr: SQLWrapper, pattern: string): SQL {
	return coreStore(db) === "postgres"
		? sql`lower((${expr}) COLLATE "C") LIKE ${pattern}`
		: sql`LOWER(${expr}) LIKE ${pattern}`;
}

/**
 * Postgres search text, one folded string per row, each served by a trigram
 * GIN index in drizzle-pg/20261210193917_catalog-search-ascii-lower. Matching
 * every column separately cannot use an index, so a search read every app and
 * every tool description twice and hit the statement timeout once the catalog
 * passed 30,000 apps (Work 01139de6). The index still leaves each candidate
 * row to be rechecked, so a term found in thousands of apps folds each of
 * their texts once (Work d73a062b). The unit separator keeps a term from
 * matching across two fields. These expressions must stay identical to the
 * indexes.
 */
const joinFolded = (columns: string[]) =>
	sql.raw(
		`lower((${columns.map((column) => `coalesce(${column}, '')`).join(` || E'\\x1f' || `)}) COLLATE "C")`,
	);
const APP_SEARCH_TEXT = joinFolded([
	"name",
	"description",
	"developer",
	"slug",
	"model_description",
	"seo_description",
	"keywords_for_discovery::text",
	"keywords_for_triggering::text",
	"categories::text",
	"sub_categories::text",
]);
const TOOL_NAME_TEXT = joinFolded(["tool_name", "title"]);
const TOOL_DESCRIPTION_TEXT = joinFolded(["description"]);

/** Catalog ids whose active tools match `pattern` in `text`. */
function postgresToolMatches(text: SQL, pattern: string): SQL {
	return sql`SELECT "catalog_app_id" FROM catalog.app_catalog_mcp_tools
		WHERE "removed_at" IS NULL AND ${text} LIKE ${pattern}`;
}

function lowerEq(db: Database, expr: SQLWrapper, value: string): SQL {
	return coreStore(db) === "postgres"
		? sql`lower((${expr}) COLLATE "C") = ${value}`
		: sql`LOWER(${expr}) = ${value}`;
}

function asText(db: Database, column: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`${column}::text`
		: sql`CAST(${column} AS TEXT)`;
}

/**
 * List catalog apps with filtering and pagination
 */
export async function listCatalogApps(
	db: Database,
	options: ListCatalogAppsOptions = {},
): Promise<{
	apps: CatalogApp[];
	total: number;
}> {
	const { apps, total } = await readCatalogPage(db, options, false);
	return { apps, total };
}

export function listCatalogBrowsePage(
	db: Database,
	options: Omit<ListCatalogAppsOptions, "includeAll" | "includeUnreleased">,
) {
	return readCatalogPage(db, options, true);
}

type PrimaryStoreListing = Pick<
	CatalogStoreListing,
	"source" | "sourceAppId" | "regions"
>;

/** Project only the store and base-app fields used by public catalog browse. */
function browseColumns(db: Database) {
	const postgres = coreStore(db) === "postgres";
	const { appCatalog, appCatalogStoreListings: listings } = catalogTables(db);
	const baseApps = coreTable(db, schemaApps);
	const listingObject = postgres ? sql`jsonb_build_object` : sql`json_object`;
	const regions = postgres ? listings.regions : sql`json(${listings.regions})`;
	const primaryListing = db
		.select({
			value: sql`${listingObject}(
				'source', ${listings.source},
				'sourceAppId', ${listings.sourceAppId},
				'regions', ${regions}
			)`.as("listing_summary"),
		})
		.from(listings)
		.where(eq(listings.catalogAppId, appCatalog.id))
		.orderBy(sql`CASE ${listings.source}
			WHEN 'official' THEN 0
			WHEN 'tedix' THEN 1
			WHEN 'chatgpt' THEN 2
			WHEN 'claude' THEN 3
			WHEN 'community' THEN 4
			WHEN 'manual' THEN 5
			ELSE 100 END`)
		.limit(1);
	// A catalog base app is shared. Tenant forks have a source app and are
	// excluded, as in listBaseAppsForCatalogApps.
	const baseAppMetadata = db
		.select({
			value:
				sql`coalesce(nullif(${asText(db, baseApps.metadata)}, 'null'), '{}')`.as(
					"base_metadata",
				),
		})
		.from(baseApps)
		.where(
			and(
				eq(baseApps.catalogAppId, appCatalog.id),
				isNull(baseApps.sourceAppId),
			),
		)
		.limit(1);
	return {
		primaryListing: sql<PrimaryStoreListing | null>`(${primaryListing})`
			.mapWith((value: PrimaryStoreListing | string) =>
				typeof value === "string"
					? (JSON.parse(value) as PrimaryStoreListing)
					: value,
			)
			.as("browse_primary_listing"),
		baseAppMetadata: sql<unknown>`(${baseAppMetadata})`
			.mapWith((value): unknown =>
				typeof value === "string" ? JSON.parse(value) : value,
			)
			.as("browse_base_metadata"),
	};
}

async function readCatalogPage(
	db: Database,
	options: ListCatalogAppsOptions,
	includeBrowseColumns: boolean,
) {
	const {
		search,
		semanticMatches,
		category,
		connectorType,
		developerType,
		source,
		hasInteractive,
		hasWrites,
		healthStatus,
		region,
		tag,
		sortBy,
		sortDir,
		limit = 100,
		offset = 0,
		includeAll = false,
		includeUnreleased = false,
		hideShadowedVariants = false,
	} = options;
	const postgres = coreStore(db) === "postgres";
	const {
		appCatalog,
		appCatalogBrowseTotals,
		appCatalogMcpTools,
		appCatalogStoreListings,
	} = catalogTables(db);
	const mcpToolsTable = postgres
		? sql`catalog.app_catalog_mcp_tools`
		: sql`app_catalog_mcp_tools`;
	const storeListingsTable = postgres
		? sql`catalog.app_catalog_store_listings`
		: sql`app_catalog_store_listings`;
	const pageColumns = {
		...prefixedColumns(appCatalog, "catalog"),
		...(includeBrowseColumns ? browseColumns(db) : undefined),
	};

	// Default: only trusted, discoverable, enabled, RELEASED apps
	const conditions: Array<SQL | undefined> = catalogVisibilityConditions(
		db,
		appCatalog,
		{ includeAll, includeUnreleased },
	);

	if (hideShadowedVariants) {
		conditions.push(
			buildHideShadowedVariantsCondition(db, { includeAll, includeUnreleased }),
		);
	}

	// Search filter — searches across all discoverable text fields
	// Use LOWER() + LIKE for case-insensitive search in SQLite (D1 doesn't support ILIKE)
	// JSON array fields (keywords, categories) are cast to text and matched with LIKE
	const normalizedSearch = search?.trim().toLowerCase() ?? "";
	const normalizedSemanticMatches = (semanticMatches ?? []).filter(
		(match) => match.id && Number.isFinite(match.score),
	);
	const semanticMatchesJson =
		normalizedSemanticMatches.length > 0
			? JSON.stringify(normalizedSemanticMatches)
			: null;
	if (normalizedSearch) {
		const searchPattern = `%${normalizedSearch}%`;
		// Postgres matches the folded texts. A trigram index narrows a term of
		// three or more characters; a shorter one reads every text once, which
		// still costs less than matching each column (Work d73a062b).
		const lexicalCondition = postgres
			? sql`${appCatalog.id} IN (
					SELECT "id" FROM catalog.app_catalog AS search_app
					WHERE ${APP_SEARCH_TEXT} LIKE ${searchPattern}
					UNION ${postgresToolMatches(TOOL_NAME_TEXT, searchPattern)}
					UNION ${postgresToolMatches(TOOL_DESCRIPTION_TEXT, searchPattern)}
				)`
			: or(
					lowerLike(db, appCatalog.name, searchPattern),
					lowerLike(db, appCatalog.description, searchPattern),
					lowerLike(db, appCatalog.developer, searchPattern),
					lowerLike(db, appCatalog.slug, searchPattern),
					lowerLike(db, appCatalog.modelDescription, searchPattern),
					lowerLike(db, appCatalog.seoDescription, searchPattern),
					lowerLike(
						db,
						asText(db, appCatalog.keywordsForDiscovery),
						searchPattern,
					),
					lowerLike(
						db,
						asText(db, appCatalog.keywordsForTriggering),
						searchPattern,
					),
					lowerLike(db, asText(db, appCatalog.categories), searchPattern),
					lowerLike(db, asText(db, appCatalog.subCategories), searchPattern),
					sql`EXISTS (
					SELECT 1 FROM ${mcpToolsTable}
					WHERE ${appCatalogMcpTools.catalogAppId} = ${appCatalog.id}
						AND ${appCatalogMcpTools.removedAt} IS NULL
						AND (
							${lowerLike(db, appCatalogMcpTools.toolName, searchPattern)}
							OR ${lowerLike(db, appCatalogMcpTools.title, searchPattern)}
							OR ${lowerLike(db, appCatalogMcpTools.description, searchPattern)}
						)
				)`,
				);
		const semanticIds = normalizedSemanticMatches.map((match) => match.id);
		const semanticIdChunks = chunkForBoundParams(semanticIds, 50);
		conditions.push(
			semanticMatchesJson && semanticIdChunks.length > 0
				? or(
						lexicalCondition,
						...semanticIdChunks.map((chunk) => inArray(appCatalog.id, chunk)),
					)
				: lexicalCondition,
		);
	}

	// Category filter
	if (category) {
		const categoryValues = catalogCategoryFilterValues(category);
		conditions.push(
			categoryValues.length > 0
				? // bound-params: fixed category->values mapping from
					// catalogCategoryFilterValues, never caller data
					inArray(appCatalog.category, categoryValues)
				: sql`1 = 0`,
		);
	}

	// Connector type filter
	if (connectorType) {
		conditions.push(
			eq(appCatalog.connectorType, connectorType as ConnectorType),
		);
	}

	// Developer type filter
	if (developerType) {
		conditions.push(
			eq(appCatalog.developerType, developerType as DeveloperType),
		);
	}

	// Source filter — store_listings owns the per-store source
	if (source) {
		conditions.push(
			sql`EXISTS (SELECT 1 FROM ${storeListingsTable} WHERE catalog_app_id = ${appCatalog.id} AND source = ${source})`,
		);
	}

	// Capability filters
	if (hasInteractive !== undefined) {
		conditions.push(eq(appCatalog.hasInteractive, hasInteractive));
	}

	if (hasWrites !== undefined) {
		conditions.push(eq(appCatalog.hasWrites, hasWrites));
	}

	// Region filter — store_listings owns the per-store regions
	if (region) {
		conditions.push(
			postgres
				? sql`EXISTS (SELECT 1 FROM ${storeListingsTable} WHERE catalog_app_id = ${appCatalog.id} AND jsonb_array_length(regions) > 0 AND regions::text LIKE ${`%"${region}"%`})`
				: sql`EXISTS (SELECT 1 FROM ${storeListingsTable} WHERE catalog_app_id = ${appCatalog.id} AND json_array_length(regions) > 0 AND regions LIKE ${`%"${region}"%`})`,
		);
	}

	// Health status filter
	if (healthStatus) {
		conditions.push(eq(appCatalog.healthStatus, healthStatus as HealthStatus));
	}

	// Tag filter - search within the categories JSON array
	if (tag) {
		conditions.push(
			sql`${asText(db, appCatalog.categories)} LIKE ${`%"${tag}"%`}`,
		);
	}

	const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

	// Sorting
	const effectiveSortBy = sortBy ?? (normalizedSearch ? "relevance" : "name");
	const effectiveSortDir =
		sortDir ?? (effectiveSortBy === "name" ? "asc" : "desc");

	let orderBy: Array<ReturnType<typeof asc> | ReturnType<typeof desc> | SQL> =
		[];
	// COALESCE so apps without source_created_at (NATIVE, SERVICE, Claude entries
	// missing createdOn) sort by first_seen_at instead of falling to the bottom.
	const effectiveDate = sql`COALESCE(${appCatalog.sourceCreatedAt}, ${jsonRead(db, appCatalog.firstSeen, ["at"])})`;
	switch (effectiveSortBy) {
		case "relevance": {
			const exact = normalizedSearch;
			const prefix = `${normalizedSearch}%`;
			const contains = `%${normalizedSearch}%`;
			const toolNameMatch = postgres
				? sql`${appCatalog.id} IN (${postgresToolMatches(TOOL_NAME_TEXT, contains)})`
				: sql`EXISTS (
						SELECT 1 FROM ${mcpToolsTable}
						WHERE ${appCatalogMcpTools.catalogAppId} = ${appCatalog.id}
							AND ${appCatalogMcpTools.removedAt} IS NULL
							AND (
								${lowerLike(db, appCatalogMcpTools.toolName, contains)}
								OR ${lowerLike(db, appCatalogMcpTools.title, contains)}
							)
					)`;
			const toolDescriptionMatch = postgres
				? sql`${appCatalog.id} IN (${postgresToolMatches(TOOL_DESCRIPTION_TEXT, contains)})`
				: sql`EXISTS (
						SELECT 1 FROM ${mcpToolsTable}
						WHERE ${appCatalogMcpTools.catalogAppId} = ${appCatalog.id}
							AND ${appCatalogMcpTools.removedAt} IS NULL
							AND ${lowerLike(db, appCatalogMcpTools.description, contains)}
					)`;
			const lexicalRank = sql`(
				CASE
					WHEN ${lowerEq(db, appCatalog.name, exact)} THEN 1000
					WHEN ${lowerEq(db, appCatalog.slug, exact)} THEN 950
					WHEN ${lowerLike(db, appCatalog.name, prefix)} THEN 850
					WHEN ${lowerEq(db, appCatalog.developer, exact)} THEN 780
					WHEN ${lowerLike(db, appCatalog.slug, prefix)} THEN 740
					WHEN ${lowerLike(db, appCatalog.developer, prefix)} THEN 700
					WHEN ${lowerLike(db, appCatalog.name, contains)} THEN 620
					WHEN ${lowerLike(db, appCatalog.category, contains)} THEN 560
					WHEN ${lowerLike(db, appCatalog.developer, contains)} THEN 520
					WHEN ${toolNameMatch} THEN 460
					WHEN ${lowerLike(db, asText(db, appCatalog.keywordsForTriggering), contains)} THEN 420
					WHEN ${lowerLike(db, asText(db, appCatalog.keywordsForDiscovery), contains)} THEN 380
					WHEN ${lowerLike(db, appCatalog.seoDescription, contains)} THEN 300
					WHEN ${lowerLike(db, appCatalog.description, contains)} THEN 260
					WHEN ${lowerLike(db, appCatalog.modelDescription, contains)} THEN 220
					WHEN ${toolDescriptionMatch} THEN 180
					ELSE 0
				END
				+ CASE WHEN ${appCatalog.healthStatus} IN ('healthy', 'degraded', 'requires_auth') THEN 30 ELSE 0 END
				+ CASE WHEN COALESCE(${appCatalog.mcpToolCount}, 0) > 0 THEN 20 ELSE 0 END
			)`;
			// Postgres looks each id up in one object instead of scanning the
			// candidate array once per matching app.
			const semanticRank = semanticMatchesJson
				? postgres
					? sql`COALESCE((${JSON.stringify(
							Object.fromEntries(
								normalizedSemanticMatches.map((match) => [
									match.id,
									match.score,
								]),
							),
						)}::text::jsonb ->> ${appCatalog.id})::double precision * 500, 0)`
					: sql`COALESCE((
						SELECT CAST(json_extract(value, '$.score') AS REAL) * 500
						FROM json_each(${semanticMatchesJson})
						WHERE json_extract(value, '$.id') = ${appCatalog.id}
					), 0)`
				: sql`0`;
			const searchRank = sql`(${lexicalRank} + ${semanticRank})`;
			orderBy = [desc(searchRank), asc(appCatalog.name)];
			break;
		}
		case "sourceCreatedAt":
			orderBy = [
				effectiveSortDir === "asc" ? asc(effectiveDate) : desc(effectiveDate),
				asc(appCatalog.name),
			];
			break;
		case "updatedAt":
			orderBy = [
				effectiveSortDir === "asc"
					? asc(appCatalog.updatedAt)
					: desc(appCatalog.updatedAt),
				asc(appCatalog.name),
			];
			break;
		case "lastSyncedAt":
			orderBy = [
				effectiveSortDir === "asc"
					? asc(appCatalog.lastSyncedAt)
					: desc(appCatalog.lastSyncedAt),
				asc(appCatalog.name),
			];
			break;
		default:
			orderBy = [
				effectiveSortDir === "desc"
					? desc(appCatalog.name)
					: asc(appCatalog.name),
			];
	}

	const unfilteredPublicBrowse =
		!includeAll &&
		!includeUnreleased &&
		!normalizedSearch &&
		!category &&
		!connectorType &&
		!developerType &&
		!source &&
		hasInteractive === undefined &&
		hasWrites === undefined &&
		!healthStatus &&
		!region &&
		!tag;
	const nameIndex = postgres
		? appCatalog
		: hideShadowedVariants
			? sql`${appCatalog} INDEXED BY app_catalog_explore_name_idx`
			: sql`${appCatalog} INDEXED BY app_catalog_public_browse_name_idx`;

	// A public page filtered by category or health status. Left to itself
	// SQLite reads every discoverable app for the count and again for the page
	// (18,560 rows each on 17 Nov 2026, whatever the category). The filter's own
	// index reads only the apps of that category or status.
	const filterIndex =
		postgres || includeAll || includeUnreleased || normalizedSearch
			? null
			: category && catalogCategoryFilterValues(category).length > 0
				? sql`${appCatalog} INDEXED BY app_catalog_category_idx`
				: healthStatus
					? sql`${appCatalog} INDEXED BY app_catalog_health_status_idx`
					: null;
	if (filterIndex) {
		const [counted] = await db
			.select({
				total: sql<number>`count(*)`.as("total"),
				browseTotal: sql<number | null>`(SELECT ${
					hideShadowedVariants
						? appCatalogBrowseTotals.exploreTotal
						: appCatalogBrowseTotals.total
				} FROM ${appCatalogBrowseTotals} WHERE ${appCatalogBrowseTotals.id} = 'public')`.as(
					"browseTotal",
				),
			})
			.from(filterIndex)
			.where(whereClause);
		const total = Number(counted?.total ?? 0);
		// Nothing on this page: the page read would return no rows.
		if (offset >= total) return { apps: [], total, roundTrips: 1 };

		// A page by name of a category alone can also walk the public name
		// index and keep the apps of the category until the page is full. That
		// reads about (offset + limit) × catalog size ÷ category size apps, so
		// it only pays for a category much larger than the page; the factor of
		// 4 allows for a category whose names are not spread evenly. Otherwise
		// the category's own apps are read and sorted.
		const byNameOfCategoryAlone =
			effectiveSortBy === "name" &&
			Boolean(category) &&
			!connectorType &&
			!developerType &&
			!source &&
			hasInteractive === undefined &&
			hasWrites === undefined &&
			!healthStatus &&
			!region &&
			!tag;
		const browseTotal = counted?.browseTotal ?? null;
		const walkNames =
			byNameOfCategoryAlone &&
			browseTotal !== null &&
			4 * (offset + limit) * browseTotal <= total * total;
		// Both ways read the same page: apps with one name keep table order.
		const tableOrder = sql`${appCatalog}."rowid"`;
		const apps = await db
			.select(pageColumns)
			.from(walkNames ? nameIndex : filterIndex)
			.where(whereClause)
			.orderBy(
				...(effectiveSortBy === "name"
					? effectiveSortDir === "desc"
						? [desc(appCatalog.name), desc(tableOrder)]
						: [asc(appCatalog.name), asc(tableOrder)]
					: orderBy),
			)
			.limit(limit)
			.offset(offset);
		return { apps, total, roundTrips: 2 };
	}

	// A Postgres search matches each row once: the page carries the total
	// instead of a second statement repeating the text match. It ranks ids
	// only: a window over the matches otherwise carries every text column
	// the sort reads, which spilled tens of MB to disk for a term found in
	// most apps (Work d73a062b). Sorting inside the window keeps just the id
	// and its sort keys; the page's rows are then read by id.
	if (postgres && normalizedSearch) {
		const position = sql<number>`row_number() OVER (ORDER BY ${sql.join(orderBy, sql`, `)})`;
		const ranked = await db
			.select({
				id: sql<string>`${appCatalog.id}`.as("search_id"),
				searchTotal: sql<number>`count(*) OVER ()`
					.mapWith(Number)
					.as("search_total"),
				position: position.as("search_position"),
			})
			.from(appCatalog)
			.where(whereClause)
			.orderBy(sql`"search_position"`)
			.limit(limit)
			.offset(offset);
		if (ranked.length > 0) {
			const ids = ranked.map((row) => row.id);
			const rows = await db
				.select(pageColumns)
				.from(appCatalog)
				// bound-params: one page of ids, at most the list limit (200)
				.where(inArray(appCatalog.id, ids));
			const byId = new Map(rows.map((app) => [app.id, app]));
			return {
				apps: ids.flatMap((id) => byId.get(id) ?? []),
				total: ranked[0]!.searchTotal,
				roundTrips: 2,
			};
		}
		if (offset === 0) return { apps: [], total: 0, roundTrips: 1 };
		// Past the last match: only the total is left to read.
		const [counted] = await db
			.select({ total: count() })
			.from(appCatalog)
			.where(whereClause);
		return { apps: [], total: Number(counted?.total ?? 0), roundTrips: 2 };
	}

	// Contains search cannot seek text; narrow by status before matching it.
	const countSource =
		!postgres && normalizedSearch && healthStatus
			? sql`${appCatalog} INDEXED BY app_catalog_health_status_idx`
			: appCatalog;
	const totalQuery = unfilteredPublicBrowse
		? buildPublicBrowseTotalStatement(db, hideShadowedVariants)
		: db.select({ total: count() }).from(countSource).where(whereClause);

	const browseTable =
		unfilteredPublicBrowse && effectiveSortBy === "name"
			? nameIndex
			: appCatalog;
	const buildPageStatement = (pageTotal?: SQL.Aliased<number | null>) =>
		db
			.select({ ...pageColumns, ...(pageTotal ? { pageTotal } : undefined) })
			.from(browseTable)
			.where(whereClause)
			.orderBy(...orderBy)
			.limit(limit)
			.offset(offset);

	if (postgres && includeBrowseColumns) {
		// An uncorrelated total runs once in Postgres. A normal page uses the
		// request's existing connection and just one statement. An empty page
		// has no row to carry the total, so read it separately.
		const apps = await buildPageStatement(
			sql<number | null>`(${totalQuery})`.mapWith(Number).as("browse_total"),
		);
		const total = apps.length
			? apps[0]?.pageTotal
			: (await totalQuery)[0]?.total;
		if (unfilteredPublicBrowse && total == null) {
			throw new Error("Catalog browse totals migration is missing");
		}
		return { apps, total: Number(total ?? 0), roundTrips: apps.length ? 1 : 2 };
	}
	// D1 pipelines the independent browse total and page in one batch.
	const [[counted], apps] = includeBrowseColumns
		? await db.batch([totalQuery, buildPageStatement()])
		: [await totalQuery, await buildPageStatement()];
	if (unfilteredPublicBrowse && counted?.total == null) {
		throw new Error("Catalog browse totals migration is missing");
	}
	return {
		apps,
		total: Number(counted?.total ?? 0),
		roundTrips: includeBrowseColumns ? 1 : 2,
	};
}

/** Dated observations on publicly visible ChatGPT listings. Counts belong to
 * individual sweeps and cannot be summed into a shared query population. */
export async function listPublicChatgptObservations(
	db: Database,
	feedKey: string,
	offset: number,
	limit: number,
) {
	const postgres = coreStore(db) === "postgres";
	const { appCatalog, appCatalogStoreListings: listings } = catalogTables(db);
	// Bound as a parameter; catalogFeedKey also admits only a plain identifier.
	const key = catalogFeedKey(feedKey);
	const observation = jsonRead(
		db,
		listings.rawData,
		[key, "searchObservation"],
		"json",
	);
	const listingName = sql<
		string | null
	>`nullif(${jsonRead(db, observation, ["name"])}, '')`;
	const browsable = and(
		eq(appCatalog.status, "ENABLED"),
		eq(appCatalog.isDiscoverable, true),
	);
	const matchedCount = jsonRead(
		db,
		observation,
		["matchedCount"],
		"number",
	) as unknown as SQL<number>;
	const checkedAt = jsonRead(db, observation, ["checkedAt"]) as SQL<string>;
	const queryCount = jsonRead(
		db,
		observation,
		["queryCount"],
		"number",
	) as unknown as SQL<number>;
	return db
		.select({
			name: sql<string>`coalesce(${listingName}, ${appCatalog.name})`.as(
				"listing_name",
			),
			slug: sql<
				string | null
			>`case when ${browsable} and (${listingName} is null or ${listingName} = ${appCatalog.name}) then ${appCatalog.slug} end`.as(
				"catalog_slug",
			),
			storeUrl: listings.storeUrl,
			sourceAppId: listings.sourceAppId,
			checkedAt: checkedAt.as("checkedAt"),
			matchedCount: matchedCount.as("matchedCount"),
			queryCount: queryCount.as("queryCount"),
		})
		.from(listings)
		.innerJoin(appCatalog, eq(appCatalog.id, listings.catalogAppId))
		.where(
			and(
				eq(listings.source, "chatgpt"),
				eq(listings.reviewStatus, "RELEASED"),
				eq(appCatalog.reviewStatus, "RELEASED"),
				inArray(appCatalog.developerType, [
					"TRUSTED_PARTNER",
					"OAI",
					"THIRD_PARTY",
				]),
				inArray(appCatalog.status, ["ENABLED", "DISABLED"]),
				sql`coalesce(${jsonRead(db, listings.rawData, [key, "visibility"])}, 'public') <> 'private'`,
				// Health maintenance can hide or disable a connector while its native
				// store listing still has a public, dated search observation.
				or(
					browsable,
					and(
						sql`${listingName} is not null`,
						sql`${listings.storeUrl} like 'https://chatgpt.com/apps/%'`,
					),
				),
				sql`${matchedCount} >= 0`,
				sql`${queryCount} > 0`,
				postgres
					? sql`${checkedAt} ~ '^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}'`
					: sql`datetime(${checkedAt}) IS NOT NULL`,
			),
		)
		.orderBy(desc(matchedCount), asc(listings.sourceAppId))
		.limit(limit)
		.offset(offset);
}

export async function listPublicCatalogSitemapSlugs(
	db: Database,
): Promise<string[]> {
	const { appCatalog } = catalogTables(db);
	const rows = await db
		.select({ slug: sql<string>`${appCatalog.slug}`.as("slug") })
		.from(
			coreStore(db) === "postgres"
				? appCatalog
				: sql`${appCatalog} INDEXED BY app_catalog_explore_name_idx`,
		)
		.where(
			and(
				...catalogVisibilityConditions(db, appCatalog),
				buildHideShadowedVariantsCondition(db),
				ne(appCatalog.connectorType, "FIRST_PARTY_ECOSYSTEM"),
				ne(appCatalog.slug, ""),
			),
		)
		.orderBy(asc(appCatalog.name));
	return rows.map(({ slug }) => slug);
}

function buildPublicBrowseTotalStatement(
	db: Database,
	hideShadowedVariants: boolean,
) {
	const { appCatalogBrowseTotals } = catalogTables(db);
	return db
		.select({
			total: hideShadowedVariants
				? appCatalogBrowseTotals.exploreTotal
				: appCatalogBrowseTotals.total,
		})
		.from(appCatalogBrowseTotals)
		.where(eq(appCatalogBrowseTotals.id, "public"))
		.limit(1);
}
