import { and, eq, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { cmsRestorePermits as schemaCmsRestorePermits } from "../../schema/cms-restore-fences";
import { cmsDateTime } from "../cms-write-batch";
import type { CmsRestorePermitParams } from "./permits";

export const CMS_RESTORE_LEASE_SECONDS = 120;

/** A separate ID domain prevents treating historical timestamps as leases. */
export function cmsRestoreLeasePermit(
	input: CmsRestorePermitParams,
): CmsRestorePermitParams {
	return { ...input, permitId: `lease:v1:${input.permitId}` };
}

/** Renewal cannot resurrect an expired or deleted generation, even if its
 * delayed response arrives after the caller has lost execution authority.
 * It is a compare-and-set on its own row: the row lock orders it against a
 * sweep or reconcile delete, and it admits nothing, so no advisory lock. */
export async function renewCmsRestorePermitLease(
	db: DbQueryClient,
	input: CmsRestorePermitParams,
): Promise<boolean> {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const [rows] = await db.batch([
		db
			.update(cmsRestorePermits)
			.set({ enteredAt: cmsDateTime(db) })
			.where(
				and(
					eq(cmsRestorePermits.id, input.permitId),
					eq(cmsRestorePermits.siteId, input.siteId),
					eq(cmsRestorePermits.slug, input.slug),
					eq(cmsRestorePermits.restoreEpoch, input.restoreEpoch),
					eq(cmsRestorePermits.kind, input.kind),
					sql`${cmsRestorePermits.id} LIKE 'lease:v1:%'`,
					sql`${cmsRestorePermits.enteredAt} > ${cmsDateTime(db, "now", -CMS_RESTORE_LEASE_SECONDS)}`,
				),
			)
			.returning({ id: cmsRestorePermits.id }),
	]);
	return rows.length === 1;
}

export interface DeleteExpiredCmsRestorePermitLeasesParams {
	siteId?: string;
	limit: number;
	/** Override the sweep clock for deterministic expiry checks. */
	now?: string;
}

function expiredPermit(db: DbQueryClient, now: string) {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	return and(
		sql`${cmsRestorePermits.id} LIKE 'lease:v1:%'`,
		sql`${cmsRestorePermits.enteredAt} <= ${cmsDateTime(db, now, -CMS_RESTORE_LEASE_SECONDS)}`,
	);
}

/** Leased holders abort before expiry; administrative claims never expire by age.
 * Every Worker runs this sweep, so it takes no fleet lock: deleting a row that
 * already lost authority admits nothing. The outer predicate is rechecked on
 * the current row version, so a renewal that commits first keeps its row. */
export async function deleteExpiredCmsRestorePermitLeases(
	db: DbQueryClient,
	input: DeleteExpiredCmsRestorePermitLeasesParams,
): Promise<Array<{ id: string; siteId: string; kind: string }>> {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	if (
		!Number.isSafeInteger(input.limit) ||
		input.limit < 1 ||
		input.limit > 1_000
	)
		throw new Error("CMS restore lease sweep limit invalid");
	const stale = db
		.select({ id: cmsRestorePermits.id })
		.from(cmsRestorePermits)
		.where(
			and(
				expiredPermit(db, input.now ?? "now"),
				input.siteId ? eq(cmsRestorePermits.siteId, input.siteId) : undefined,
			),
		)
		.orderBy(cmsRestorePermits.enteredAt, cmsRestorePermits.id)
		.limit(input.limit);
	const [rows] = await db.batch([
		db
			.delete(cmsRestorePermits)
			.where(
				and(
					// bound-params: `stale` is a LIMIT subquery, not a bound list
					inArray(cmsRestorePermits.id, stale),
					expiredPermit(db, input.now ?? "now"),
				),
			)
			.returning({
				id: cmsRestorePermits.id,
				siteId: cmsRestorePermits.siteId,
				kind: cmsRestorePermits.kind,
			}),
	]);
	return rows;
}
