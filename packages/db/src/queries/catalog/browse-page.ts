import {
	and,
	asc,
	count,
	desc,
	eq,
	inArray,
	isNull,
	type SQL,
	sql,
} from "drizzle-orm";
import { coreStore } from "../../core-store/dialect";
import type { CatalogStoreListing } from "../../schema/catalog";
import { prefixedColumns } from "../../utils/select";
import { catalogTables } from "./catalog-tables";
import {
	buildCatalogListCriteria,
	type ListCatalogAppsOptions,
} from "./list-app-filters";
import type { DbClient as Database } from "../../client";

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
	const {
		appCatalog,
		appCatalogStoreListings: listings,
		apps: baseApps,
	} = catalogTables(db);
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
	const metadataText = postgres
		? sql`${baseApps.metadata}::text`
		: sql`CAST(${baseApps.metadata} AS TEXT)`;
	const baseAppMetadata = db
		.select({
			value: sql`coalesce(nullif(${metadataText}, 'null'), '{}')`.as(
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

export async function readCatalogPage(
	db: Database,
	options: ListCatalogAppsOptions,
	includeBrowseColumns: boolean,
) {
	const {
		category,
		connectorType,
		developerType,
		source,
		hasInteractive,
		hasWrites,
		healthStatus,
		region,
		tag,
		limit = 100,
		offset = 0,
		includeAll = false,
		includeUnreleased = false,
		hideShadowedVariants = false,
	} = options;
	const postgres = coreStore(db) === "postgres";
	const { appCatalog, appCatalogBrowseTotals } = catalogTables(db);
	const pageColumns = {
		...prefixedColumns(appCatalog, "catalog"),
		...(includeBrowseColumns ? browseColumns(db) : undefined),
	};

	const {
		whereClause,
		orderBy,
		effectiveSortBy,
		effectiveSortDir,
		normalizedSearch,
		unfilteredPublicBrowse,
		hasCategoryFilter,
	} = buildCatalogListCriteria(db, options);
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
			: hasCategoryFilter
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
