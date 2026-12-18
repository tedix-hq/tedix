import { and, eq, inArray, notExists, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	cmsCaptureCronPauses as schemaCmsCaptureCronPauses,
	cmsRestorePermits as schemaCmsRestorePermits,
} from "../../schema/cms-restore-fences";
import { cmsSites as schemaCmsSites } from "../../schema/cms-sites";
import {
	cmsDateTime,
	cmsEpochNow,
	runCmsAdmissionCheck,
	runCmsSitePermitWrite,
	runCmsWrite,
} from "../cms-write-batch";
import {
	siteHasNoDeprovision,
	siteHasNoFence,
	type CmsRestoreSiteParams,
} from "./site-guards";

export interface CmsRestoreWriteParams extends CmsRestoreSiteParams {
	restoreEpoch: number;
}

export interface CmsRestorePermitParams extends CmsRestoreWriteParams {
	permitId: string;
	kind: "outer" | "nested" | "scheduled";
}

/**
 * The serialized write batch is the admission point. Closing the fence and admitting
 * a permit are serialized writes, so a close cannot miss an admitted request.
 */
export async function enterCmsRestorePermit(
	db: DbQueryClient,
	input: CmsRestorePermitParams,
): Promise<boolean> {
	const cmsSites = coreTable(db, schemaCmsSites);
	const cmsCaptureCronPauses = coreTable(db, schemaCmsCaptureCronPauses);
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const rows = await runCmsSitePermitWrite(
		db,
		input.siteId,
		db
			.insert(cmsRestorePermits)
			.select(
				db
					.select({
						id: sql<string>`${input.permitId}`.as("id"),
						siteId: cmsSites.id,
						slug: cmsSites.slug,
						restoreEpoch: cmsSites.restoreEpoch,
						kind: sql<CmsRestorePermitParams["kind"]>`${input.kind}`.as("kind"),
						enteredAt: cmsDateTime(db).as("entered_at"),
					})
					.from(cmsSites)
					.where(
						and(
							eq(cmsSites.id, input.siteId),
							eq(cmsSites.slug, input.slug),
							eq(cmsSites.restoreEpoch, input.restoreEpoch),
							eq(cmsSites.status, "active"),
							siteHasNoFence(db),
							siteHasNoDeprovision(db),
							// A scheduled permit also waits for an unexpired capture pause.
							input.kind === "scheduled"
								? notExists(
										db
											.select({ one: sql`1` })
											.from(cmsCaptureCronPauses)
											.where(
												and(
													eq(cmsCaptureCronPauses.siteId, cmsSites.id),
													eq(cmsCaptureCronPauses.slug, cmsSites.slug),
													sql`${cmsCaptureCronPauses.expiresAtUnix} > ${cmsEpochNow(db)}`,
												),
											),
									)
								: undefined,
						),
					),
			)
			.onConflictDoNothing({ target: cmsRestorePermits.id })
			.returning({ id: cmsRestorePermits.id }),
	);
	return rows.length === 1;
}

/** A guarded no-op UPDATE uses the primary, rather than a possibly stale read.
 * It changes no admission state, so the shared fleet lock is enough to order it
 * against a fence close or deprovision without queueing behind other sites. */
export async function checkCmsRestoreWriteAdmission(
	db: DbQueryClient,
	input: CmsRestoreWriteParams,
): Promise<boolean> {
	const cmsSites = coreTable(db, schemaCmsSites);
	const rows = await runCmsAdmissionCheck(
		db,
		db
			.update(cmsSites)
			.set({ restoreEpoch: sql`${cmsSites.restoreEpoch}` })
			.where(
				and(
					eq(cmsSites.id, input.siteId),
					eq(cmsSites.slug, input.slug),
					eq(cmsSites.restoreEpoch, input.restoreEpoch),
					eq(cmsSites.status, "active"),
					siteHasNoFence(db),
					siteHasNoDeprovision(db),
				),
			)
			.returning({ siteId: cmsSites.id }),
	);
	return rows.length === 1;
}

/** A current archived site may purge its private capture, but a restore close
 * or deprovision reservation must drain the entire purge before proceeding. */
export async function enterCmsRecoveryPurgePermit(
	db: DbQueryClient,
	input: CmsRestorePermitParams,
): Promise<boolean> {
	const cmsSites = coreTable(db, schemaCmsSites);
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const rows = await runCmsWrite(
		db,
		db
			.insert(cmsRestorePermits)
			.select(
				db
					.select({
						id: sql<string>`${input.permitId}`.as("id"),
						siteId: cmsSites.id,
						slug: cmsSites.slug,
						restoreEpoch: cmsSites.restoreEpoch,
						kind: sql<CmsRestorePermitParams["kind"]>`${input.kind}`.as("kind"),
						enteredAt: cmsDateTime(db).as("entered_at"),
					})
					.from(cmsSites)
					.where(
						and(
							eq(cmsSites.id, input.siteId),
							eq(cmsSites.slug, input.slug),
							eq(cmsSites.restoreEpoch, input.restoreEpoch),
							inArray(cmsSites.status, ["active", "paused"]),
							siteHasNoFence(db),
							siteHasNoDeprovision(db),
						),
					),
			)
			.onConflictDoNothing({ target: cmsRestorePermits.id })
			.returning({ id: cmsRestorePermits.id }),
	);
	return rows.length === 1;
}

/** Admit media provisioning only for the immutable site awaiting activation. */
export async function enterCmsProvisioningPermit(
	db: DbQueryClient,
	input: CmsRestorePermitParams,
): Promise<boolean> {
	const cmsSites = coreTable(db, schemaCmsSites);
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const rows = await runCmsWrite(
		db,
		db
			.insert(cmsRestorePermits)
			.select(
				db
					.select({
						id: sql<string>`${input.permitId}`.as("id"),
						siteId: cmsSites.id,
						slug: cmsSites.slug,
						restoreEpoch: cmsSites.restoreEpoch,
						kind: sql<CmsRestorePermitParams["kind"]>`${input.kind}`.as("kind"),
						enteredAt: cmsDateTime(db).as("entered_at"),
					})
					.from(cmsSites)
					.where(
						and(
							eq(cmsSites.id, input.siteId),
							eq(cmsSites.slug, input.slug),
							eq(cmsSites.restoreEpoch, input.restoreEpoch),
							eq(cmsSites.status, "provisioning"),
							siteHasNoFence(db),
							siteHasNoDeprovision(db),
						),
					),
			)
			.onConflictDoNothing({ target: cmsRestorePermits.id })
			.returning({ id: cmsRestorePermits.id }),
	);
	return rows.length === 1;
}

/** The owner removes only its own claim; missing claims remain visible to reconciliation. */
export async function leaveCmsRestorePermit(
	db: DbQueryClient,
	input: CmsRestorePermitParams,
): Promise<boolean> {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const rows = await runCmsSitePermitWrite(
		db,
		input.siteId,
		db
			.delete(cmsRestorePermits)
			.where(
				and(
					eq(cmsRestorePermits.id, input.permitId),
					eq(cmsRestorePermits.siteId, input.siteId),
					eq(cmsRestorePermits.slug, input.slug),
					eq(cmsRestorePermits.restoreEpoch, input.restoreEpoch),
					eq(cmsRestorePermits.kind, input.kind),
				),
			)
			.returning({ id: cmsRestorePermits.id }),
	);
	return rows.length === 1;
}

/** After durable completion proof, an already reconciled claim is success.
 * A conflicting row with the same ID must remain visible and fail closed. */
export async function leaveCompletedCmsScheduledPermit(
	db: DbQueryClient,
	input: CmsRestorePermitParams,
): Promise<boolean> {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	if (input.kind !== "scheduled") return false;
	if (await leaveCmsRestorePermit(db, input)) return true;
	const rows = await db
		.select({ id: cmsRestorePermits.id })
		.from(cmsRestorePermits)
		.where(eq(cmsRestorePermits.id, input.permitId))
		.limit(1);
	return rows.length === 0;
}

/** Bundle retention runs directly in the cron invocation, whose platform wall
 * limit is 15 minutes. An hour allows for cancellation and outstanding I/O.
 * HTTP, DO and tenant RPC permits have no such bound and are never swept here.
 * https://developers.cloudflare.com/workers/platform/limits/#duration
 */
export async function deleteExpiredCmsBundleRetentionPermits(
	db: DbQueryClient,
	input: { site?: CmsRestoreSiteParams; limit: number },
): Promise<number> {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const stale = db
		.select({ id: cmsRestorePermits.id })
		.from(cmsRestorePermits)
		.where(
			and(
				eq(cmsRestorePermits.kind, "scheduled"),
				sql`${cmsRestorePermits.id} LIKE 'bundle-retention:%'`,
				sql`${cmsRestorePermits.enteredAt} < ${cmsDateTime(db, "now", -3600)}`,
				input.site
					? eq(cmsRestorePermits.siteId, input.site.siteId)
					: undefined,
				input.site ? eq(cmsRestorePermits.slug, input.site.slug) : undefined,
			),
		)
		.limit(input.limit);
	const rows = await runCmsWrite(
		db,
		db
			.delete(cmsRestorePermits)
			// bound-params: `stale` is a LIMIT subquery, not a bound list
			.where(inArray(cmsRestorePermits.id, stale))
			.returning({ id: cmsRestorePermits.id }),
	);
	return rows.length;
}
