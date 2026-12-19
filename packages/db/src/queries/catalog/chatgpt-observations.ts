import { and, asc, desc, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { coreStore, jsonRead } from "../../core-store/dialect";
import { catalogTables } from "./catalog-tables";
import { catalogFeedKey } from "./sync-logs";
import type { DbClient as Database } from "../../client";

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
