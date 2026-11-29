import { sql } from "drizzle-orm";
import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import { coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";

/** CMS admission predicates depend on serialized writes across its tables.
 * Acquire the Postgres lock before the next statement's READ COMMITTED snapshot.
 * Keeping it in the same batch preserves the single round trip and transaction.
 */
export async function runCmsWriteBatch<
	T extends readonly [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
>(db: DbQueryClient, statements: T): Promise<BatchResponse<T>> {
	if (coreStore(db) === "d1") return db.batch(statements);
	const lock = db
		.select({
			lock: sql`pg_advisory_xact_lock(hashtextextended('cms-write', 0))`,
		})
		.from(sql`(select 1) as cms_lock`);
	const results = await db.batch([lock, ...statements]);
	return results.slice(1) as BatchResponse<T>;
}

export async function runCmsWrite<T extends BatchItem<"sqlite">>(
	db: DbQueryClient,
	statement: T,
): Promise<T["_"]["result"]> {
	return (await runCmsWriteBatch(db, [statement]))[0];
}

function sharedFleetLock(db: DbQueryClient) {
	return db
		.select({
			lock: sql`pg_advisory_xact_lock_shared(hashtextextended('cms-write', 0))`,
		})
		.from(sql`(select 1) as cms_fleet_lock`);
}

/** Lock guarantees on Postgres (D1 batches are already serialized):
 * - Exclusive `cms-write` (runCmsWriteBatch): writes that change a site's
 *   admission state (fence close/release, epoch, status, deprovision, pause)
 *   run one at a time, after every shared holder has committed.
 * - Shared `cms-write`: a statement whose predicate reads admission state
 *   cannot interleave with such a write, so a restore drain that starts after
 *   a close commits sees every admitted row. Shared holders never wait for
 *   each other, only for an exclusive writer.
 * - Site `cms-permit` key: permit entry and release on one site are ordered.
 * Lease renewal and expiry sweeps touch only existing permit rows by key and
 * cannot admit anything, so they rely on row locks and take no advisory lock.
 */
export async function runCmsAdmissionCheck<T extends BatchItem<"sqlite">>(
	db: DbQueryClient,
	statement: T,
): Promise<T["_"]["result"]> {
	if (coreStore(db) === "d1") return (await db.batch([statement]))[0];
	const [, result] = await db.batch([sharedFleetLock(db), statement]);
	return result;
}

/** Permit entry and release touch one site. A shared fleet lock still excludes
 * older Workers and writers that check fences or mutate multiple sites.
 * The two-integer advisory key is disjoint from the fleet's bigint key.
 */
export async function runCmsSitePermitWrite<T extends BatchItem<"sqlite">>(
	db: DbQueryClient,
	siteId: string,
	statement: T,
): Promise<T["_"]["result"]> {
	if (coreStore(db) === "d1") return (await db.batch([statement]))[0];
	const fleet = sharedFleetLock(db);
	const site = db
		.select({
			lock: sql`pg_advisory_xact_lock(hashtext('cms-permit'), hashtext(${siteId}))`,
		})
		.from(sql`(select 1) as cms_site_lock`);
	const [, , result] = await db.batch([fleet, site, statement]);
	return result;
}

export function cmsDateTime(db: DbQueryClient, now = "now", offsetSeconds = 0) {
	return coreStore(db) === "postgres"
		? sql`to_char(((CASE WHEN ${now}::text = 'now' THEN statement_timestamp() ELSE ${now}::timestamptz END) + ${offsetSeconds}::integer * interval '1 second') AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`
		: sql`datetime(${now}, ${`${offsetSeconds} seconds`})`;
}

export function cmsEpochNow(db: DbQueryClient) {
	return coreStore(db) === "postgres"
		? sql`floor(extract(epoch FROM statement_timestamp()))::bigint`
		: sql`unixepoch()`;
}
