import { and, asc, desc, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { pgTextArray } from "../../core-store/pg-sql";
import { appCatalog } from "../../schema-pg/tables/access";
import { appCatalogStoreListings as listings } from "../../schema-pg/tables/app-catalog";
import { catalogFeedKey } from "./sync-logs";
import type { DbQueryClient as Database } from "../../query-client";

/** A constant JSON path literal, so SELECT and ORDER BY reads stay identical. */
function jsonPath(segments: readonly string[]): SQL {
	return sql.raw(`'${pgTextArray(segments).replaceAll("'", "''")}'::text[]`);
}

function jsonNumber(document: SQL, field: string): SQL<number> {
	const path = jsonPath([field]);
	return sql<number>`CASE WHEN jsonb_typeof(${document} #> ${path}) = 'number' THEN (${document} #>> ${path})::numeric END`.mapWith(
		Number,
	);
}

/** Dated observations on publicly visible ChatGPT listings. Counts belong to
 * individual sweeps and cannot be summed into a shared query population. */
export async function listPublicChatgptObservations(
	db: Database,
	feedKey: string,
	offset: number,
	limit: number,
) {
	// catalogFeedKey admits only a plain identifier.
	const key = catalogFeedKey(feedKey);
	const observation = sql`${listings.rawData} #> ${jsonPath([key, "searchObservation"])}`;
	const listingName = sql<
		string | null
	>`nullif(${observation} #>> ${jsonPath(["name"])}, '')`;
	const browsable = and(
		eq(appCatalog.status, "ENABLED"),
		eq(appCatalog.isDiscoverable, true),
	);
	const matchedCount = jsonNumber(observation, "matchedCount");
	const checkedAt = sql<string>`${observation} #>> ${jsonPath(["checkedAt"])}`;
	const queryCount = jsonNumber(observation, "queryCount");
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
				sql`coalesce(${listings.rawData} #>> ${jsonPath([key, "visibility"])}, 'public') <> 'private'`,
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
				sql`${checkedAt} ~ '^\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}'`,
			),
		)
		.orderBy(desc(matchedCount), asc(listings.sourceAppId))
		.limit(limit)
		.offset(offset);
}
