import {
	and,
	asc,
	desc,
	eq,
	inArray,
	or,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { coreStore, jsonRead } from "../../core-store/dialect";
import type {
	ConnectorType,
	DeveloperType,
	HealthStatus,
	Source,
} from "../../schema/catalog";
import { chunkForBoundParams } from "../../utils/batch";
import { catalogCategoryFilterValues } from "./category-filters";
import { catalogTables } from "./catalog-tables";
import type { DbClient as Database } from "../../client";
import {
	buildHideShadowedVariantsCondition,
	catalogVisibilityConditions,
} from "./catalog-visibility";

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

export function buildCatalogListCriteria(
	db: Database,
	options: ListCatalogAppsOptions,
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
		includeAll = false,
		includeUnreleased = false,
		hideShadowedVariants = false,
	} = options;
	const postgres = coreStore(db) === "postgres";
	const { appCatalog, appCatalogMcpTools } = catalogTables(db);
	const mcpToolsTable = postgres
		? sql`catalog.app_catalog_mcp_tools`
		: sql`app_catalog_mcp_tools`;
	const storeListingsTable = postgres
		? sql`catalog.app_catalog_store_listings`
		: sql`app_catalog_store_listings`;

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
	const categoryValues = category ? catalogCategoryFilterValues(category) : [];
	if (category) {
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

	return {
		whereClause,
		orderBy,
		effectiveSortBy,
		effectiveSortDir,
		normalizedSearch,
		unfilteredPublicBrowse,
		hasCategoryFilter: categoryValues.length > 0,
	};
}
