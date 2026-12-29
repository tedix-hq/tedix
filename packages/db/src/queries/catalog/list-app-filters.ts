import { and, asc, desc, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { pgTextArray } from "../../core-store/pg-sql";
import type {
	ConnectorType,
	DeveloperType,
	HealthStatus,
	Source,
} from "../../schema/catalog";
import { appCatalog } from "../../schema-pg/tables/access";
import { catalogCategoryFilterValues } from "./category-filters";
import type { DbClient as Database } from "../../client";
import {
	buildHideShadowedVariantsCondition,
	catalogVisibilityConditions,
} from "./catalog-visibility";
import { catalogPreparedSql } from "./vendor-variant-sql";
import {
	asText,
	lowerEq,
	lowerLike,
	postgresToolMatches,
} from "./list-app-sql";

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
	/** If true, only apps with a prepared base app that can be added now. */
	installable?: boolean;
	noSignIn?: boolean;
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
		installable,
		noSignIn,
		region,
		tag,
		sortBy,
		sortDir,
		includeAll = false,
		includeUnreleased = false,
		hideShadowedVariants = false,
	} = options;
	const storeListingsTable = sql`catalog.app_catalog_store_listings`;

	// Default: only trusted, discoverable, enabled, RELEASED apps
	const conditions: Array<SQL | undefined> = catalogVisibilityConditions(
		appCatalog,
		{ includeAll, includeUnreleased },
	);

	if (hideShadowedVariants) {
		conditions.push(
			buildHideShadowedVariantsCondition(db, { includeAll, includeUnreleased }),
		);
	}

	// Search filter — searches across all discoverable text fields
	const normalizedSearch = search?.trim().toLowerCase() ?? "";
	const normalizedSemanticMatches = (semanticMatches ?? []).filter(
		(match) => match.id && Number.isFinite(match.score),
	);
	const semanticIds = normalizedSemanticMatches.map((match) => match.id);
	if (normalizedSearch) {
		const searchPattern = `%${normalizedSearch}%`;
		// Postgres matches the folded texts. A trigram index narrows a term of
		// three or more characters; a shorter one reads every text once, which
		// still costs less than matching each column (Work d73a062b).
		const lexicalCondition = sql`${appCatalog.id} IN (
				SELECT "id" FROM catalog.app_catalog AS search_app
				WHERE ${APP_SEARCH_TEXT} LIKE ${searchPattern}
				UNION ${postgresToolMatches(TOOL_NAME_TEXT, searchPattern)}
				UNION ${postgresToolMatches(TOOL_DESCRIPTION_TEXT, searchPattern)}
			)`;
		conditions.push(
			semanticIds.length > 0
				? or(
						lexicalCondition,
						sql`${appCatalog.id} = ANY(${pgTextArray(semanticIds)}::text[])`,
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
			sql`EXISTS (SELECT 1 FROM ${storeListingsTable} WHERE catalog_app_id = ${appCatalog.id} AND jsonb_array_length(regions) > 0 AND regions::text LIKE ${`%"${region}"%`})`,
		);
	}

	// Health status filter
	if (healthStatus) {
		conditions.push(eq(appCatalog.healthStatus, healthStatus as HealthStatus));
	}

	// Base apps are few, so they narrow the catalog before its rows are read.
	if (noSignIn) {
		conditions.push(
			sql`${appCatalog.authTypes} = '["NONE"]'::jsonb AND ${appCatalog.healthStatus} IS DISTINCT FROM 'requires_auth'`,
		);
	}
	if (installable || noSignIn) {
		conditions.push(catalogPreparedSql(appCatalog));
	}

	// Tag filter - search within the categories JSON array
	if (tag) {
		conditions.push(sql`${asText(appCatalog.categories)} LIKE ${`%"${tag}"%`}`);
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
	const effectiveDate = sql`COALESCE(${appCatalog.sourceCreatedAt}, ${appCatalog.firstSeen} #>> '{"at"}'::text[])`;
	switch (effectiveSortBy) {
		case "relevance": {
			const exact = normalizedSearch;
			const prefix = `${normalizedSearch}%`;
			const contains = `%${normalizedSearch}%`;
			const toolNameMatch = sql`${appCatalog.id} IN (${postgresToolMatches(TOOL_NAME_TEXT, contains)})`;
			const toolDescriptionMatch = sql`${appCatalog.id} IN (${postgresToolMatches(TOOL_DESCRIPTION_TEXT, contains)})`;
			// An app teams can add beats a partial name match they cannot, so
			// "Jira" finds Atlassian. An exact name still beats a mention.
			const lexicalRank = sql`(
				CASE
					WHEN ${lowerEq(appCatalog.name, exact)} THEN 1000
					WHEN ${lowerEq(appCatalog.slug, exact)} THEN 950
					WHEN ${lowerLike(appCatalog.name, prefix)} THEN 850
					WHEN ${lowerEq(appCatalog.developer, exact)} THEN 780
					WHEN ${lowerLike(appCatalog.slug, prefix)} THEN 740
					WHEN ${lowerLike(appCatalog.developer, prefix)} THEN 700
					WHEN ${lowerLike(appCatalog.name, contains)} THEN 620
					WHEN ${lowerLike(appCatalog.category, contains)} THEN 560
					WHEN ${lowerLike(appCatalog.developer, contains)} THEN 520
					WHEN ${toolNameMatch} THEN 460
					WHEN ${lowerLike(asText(appCatalog.keywordsForTriggering), contains)} THEN 420
					WHEN ${lowerLike(asText(appCatalog.keywordsForDiscovery), contains)} THEN 380
					WHEN ${lowerLike(appCatalog.seoDescription, contains)} THEN 300
					WHEN ${lowerLike(appCatalog.description, contains)} THEN 260
					WHEN ${lowerLike(appCatalog.modelDescription, contains)} THEN 220
					WHEN ${toolDescriptionMatch} THEN 180
					ELSE 0
				END
				+ CASE WHEN ${appCatalog.healthStatus} IN ('healthy', 'degraded', 'requires_auth') THEN 30 ELSE 0 END
				+ CASE WHEN COALESCE(${appCatalog.mcpToolCount}, 0) > 0 THEN 20 ELSE 0 END
				+ CASE WHEN ${catalogPreparedSql(appCatalog)} THEN 600 ELSE 0 END
			)`;
			// Postgres looks each id up in one object instead of scanning the
			// candidate array once per matching app.
			const semanticRank = semanticIds.length
				? sql`COALESCE((${JSON.stringify(
						Object.fromEntries(
							normalizedSemanticMatches.map((match) => [match.id, match.score]),
						),
					)}::text::jsonb ->> ${appCatalog.id})::double precision * 500, 0)`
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
		!installable &&
		!noSignIn &&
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
