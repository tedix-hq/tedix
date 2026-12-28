import { and, count, eq, isNull, type SQL, sql } from "drizzle-orm";
import { pgTextArray } from "../../core-store/pg-sql";
import type { CatalogStoreListing } from "../../schema/catalog";
import { appCatalog, apps as baseApps } from "../../schema-pg/tables/access";
import {
	appCatalogBrowseTotals,
	appCatalogStoreListings as listings,
} from "../../schema-pg/tables/app-catalog";
import { prefixedColumns } from "../../utils/select";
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
	const primaryListing = db
		.select({
			value: sql`jsonb_build_object(
				'source', ${listings.source},
				'sourceAppId', ${listings.sourceAppId},
				'regions', ${listings.regions}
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
			value: sql`coalesce(nullif(${baseApps.metadata}::text, 'null'), '{}')`.as(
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
	const { limit = 100, offset = 0, hideShadowedVariants = false } = options;
	const pageColumns = {
		...prefixedColumns(appCatalog, "catalog"),
		...(includeBrowseColumns ? browseColumns(db) : undefined),
	};

	const { whereClause, orderBy, normalizedSearch, unfilteredPublicBrowse } =
		buildCatalogListCriteria(db, options);

	// A search matches each row once: the page carries the total instead of a
	// second statement repeating the text match. It ranks ids only: a window
	// over the matches otherwise carries every text column the sort reads,
	// which spilled tens of MB to disk for a term found in most apps (Work
	// d73a062b). Sorting inside the window keeps just the id and its sort
	// keys; the page's rows are then read by id.
	if (normalizedSearch) {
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
				.where(sql`${appCatalog.id} = ANY(${pgTextArray(ids)}::text[])`);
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

	const totalQuery = unfilteredPublicBrowse
		? buildPublicBrowseTotalStatement(db, hideShadowedVariants)
		: db.select({ total: count() }).from(appCatalog).where(whereClause);

	const buildPageStatement = (pageTotal?: SQL.Aliased<number | null>) =>
		db
			.select({ ...pageColumns, ...(pageTotal ? { pageTotal } : undefined) })
			.from(appCatalog)
			.where(whereClause)
			.orderBy(...orderBy)
			.limit(limit)
			.offset(offset);

	if (includeBrowseColumns) {
		// An uncorrelated total runs once. A normal page uses just one
		// statement. An empty page has no row to carry the total, so read it
		// separately.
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
	const [counted] = await totalQuery;
	const apps = await buildPageStatement();
	if (unfilteredPublicBrowse && counted?.total == null) {
		throw new Error("Catalog browse totals migration is missing");
	}
	return { apps, total: Number(counted?.total ?? 0), roundTrips: 2 };
}

function buildPublicBrowseTotalStatement(
	db: Database,
	hideShadowedVariants: boolean,
) {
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
