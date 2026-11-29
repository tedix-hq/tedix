import { coreTable } from "../core-store/client";
import {
	cmsDateTime,
	cmsEpochNow,
	runCmsAdmissionCheck,
	runCmsSitePermitWrite,
	runCmsWrite,
	runCmsWriteBatch,
} from "./cms-write-batch";
import {
	and,
	count,
	eq,
	exists,
	gt,
	inArray,
	isNotNull,
	notExists,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../query-client";
import { cmsDeprovisionOperations as schemaCmsDeprovisionOperations } from "../schema/cms-deprovision-operations";
import { cmsSites as schemaCmsSites } from "../schema/cms-sites";
import {
	cmsCaptureCronPauses as schemaCmsCaptureCronPauses,
	cmsRestoreFences as schemaCmsRestoreFences,
	cmsRestorePermits as schemaCmsRestorePermits,
	type CmsRestoreFenceRow,
} from "../schema/cms-restore-fences";

export interface CmsRestoreSiteParams {
	siteId: string;
	slug: string;
}

export interface CmsRestoreWriteParams extends CmsRestoreSiteParams {
	restoreEpoch: number;
}

export interface CmsRestorePermitParams extends CmsRestoreWriteParams {
	permitId: string;
	kind: "outer" | "nested" | "scheduled";
}

export const CMS_RESTORE_LEASE_SECONDS = 120;

/** A separate ID domain prevents treating historical timestamps as leases. */
export function cmsRestoreLeasePermit(
	input: CmsRestorePermitParams,
): CmsRestorePermitParams {
	return { ...input, permitId: `lease:v1:${input.permitId}` };
}

export interface CmsRestoreFenceParams extends CmsRestoreSiteParams {
	generation: string;
	captureId: string;
}

export interface CmsCaptureCronPauseParams extends CmsRestoreSiteParams {
	captureId: string;
}

/** Correlated guard: the outer `cms_sites` row has no closed restore fence. */
function siteHasNoFence(db: DbQueryClient) {
	const cmsSites = coreTable(db, schemaCmsSites);
	const cmsRestoreFences = coreTable(db, schemaCmsRestoreFences);
	return notExists(
		db
			.select({ one: sql`1` })
			.from(cmsRestoreFences)
			.where(eq(cmsRestoreFences.siteId, cmsSites.id)),
	);
}

/** Correlated guard: the outer `cms_sites` row has no deprovision reservation. */
function siteHasNoDeprovision(db: DbQueryClient) {
	const cmsDeprovisionOperations = coreTable(
		db,
		schemaCmsDeprovisionOperations,
	);
	const cmsSites = coreTable(db, schemaCmsSites);
	return notExists(
		db
			.select({ one: sql`1` })
			.from(cmsDeprovisionOperations)
			.where(eq(cmsDeprovisionOperations.id, cmsSites.id)),
	);
}

function buildDeletePausedCmsScheduledPermitsStatement(
	db: DbQueryClient,
	siteId: string,
	pauseCondition: SQL | undefined,
) {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const cmsCaptureCronPauses = coreTable(db, schemaCmsCaptureCronPauses);
	return db.delete(cmsRestorePermits).where(
		and(
			eq(cmsRestorePermits.siteId, siteId),
			eq(cmsRestorePermits.kind, "scheduled"),
			sql`${cmsRestorePermits.id} NOT LIKE 'admin:%'`,
			exists(
				db
					.select({ one: sql`1` })
					.from(cmsCaptureCronPauses)
					.where(pauseCondition),
			),
		),
	);
}

/** Terminal cleanup removes its own pause and scheduled leftovers together. */
export async function abortCmsCaptureCronPause(
	db: DbQueryClient,
	input: CmsCaptureCronPauseParams,
): Promise<number> {
	const cmsCaptureCronPauses = coreTable(db, schemaCmsCaptureCronPauses);
	const pauseCondition = and(
		eq(cmsCaptureCronPauses.siteId, input.siteId),
		eq(cmsCaptureCronPauses.slug, input.slug),
		eq(cmsCaptureCronPauses.captureId, input.captureId),
	);
	const [, rows] = await runCmsWriteBatch(db, [
		buildDeletePausedCmsScheduledPermitsStatement(
			db,
			input.siteId,
			pauseCondition,
		),
		db
			.delete(cmsCaptureCronPauses)
			.where(pauseCondition)
			.returning({ siteId: cmsCaptureCronPauses.siteId }),
	]);
	return rows.length;
}

/** Serialize pause admission against scheduled permit admission. */
export async function claimCmsCaptureCronPause(
	db: DbQueryClient,
	input: CmsCaptureCronPauseParams,
): Promise<boolean> {
	const cmsSites = coreTable(db, schemaCmsSites);
	const cmsCaptureCronPauses = coreTable(db, schemaCmsCaptureCronPauses);
	const rows = await runCmsWrite(
		db,
		db
			.insert(cmsCaptureCronPauses)
			.select(
				db
					.select({
						siteId: cmsSites.id,
						slug: cmsSites.slug,
						captureId: sql<string>`${input.captureId}`.as("capture_id"),
						expiresAtUnix: sql<number>`${cmsEpochNow(db)} + 3600`.as(
							"expires_at_unix",
						),
					})
					.from(cmsSites)
					.where(
						and(
							eq(cmsSites.id, input.siteId),
							eq(cmsSites.slug, input.slug),
							eq(cmsSites.status, "active"),
							siteHasNoFence(db),
							siteHasNoDeprovision(db),
						),
					),
			)
			.onConflictDoUpdate({
				target: cmsCaptureCronPauses.siteId,
				set: {
					slug: sql`excluded.slug`,
					captureId: sql`excluded.capture_id`,
					expiresAtUnix: sql`excluded.expires_at_unix`,
					drainedAtUnix: null,
				},
				setWhere: or(
					sql`${cmsCaptureCronPauses.expiresAtUnix} <= ${cmsEpochNow(db)}`,
					and(
						sql`${cmsCaptureCronPauses.slug} = excluded.slug`,
						sql`${cmsCaptureCronPauses.captureId} = excluded.capture_id`,
					),
				),
			})
			.returning({ siteId: cmsCaptureCronPauses.siteId }),
	);
	return rows.length === 1;
}

/** Confirm exact pause ownership; older scheduled runs do not block capture. */
export async function confirmCmsCaptureCronPause(
	db: DbQueryClient,
	input: CmsCaptureCronPauseParams,
): Promise<boolean> {
	const cmsCaptureCronPauses = coreTable(db, schemaCmsCaptureCronPauses);
	const rows = await runCmsWrite(
		db,
		db
			.update(cmsCaptureCronPauses)
			.set({ drainedAtUnix: cmsEpochNow(db) })
			.where(
				and(
					eq(cmsCaptureCronPauses.siteId, input.siteId),
					eq(cmsCaptureCronPauses.slug, input.slug),
					eq(cmsCaptureCronPauses.captureId, input.captureId),
					sql`${cmsCaptureCronPauses.expiresAtUnix} > ${cmsEpochNow(db)}`,
				),
			)
			.returning({ siteId: cmsCaptureCronPauses.siteId }),
	);
	return rows.length === 1;
}

/** Check close to publication, leaving a minute for the short manifest write. */
export async function assertCmsCaptureCronPause(
	db: DbQueryClient,
	input: CmsCaptureCronPauseParams,
): Promise<boolean> {
	const cmsCaptureCronPauses = coreTable(db, schemaCmsCaptureCronPauses);
	const rows = await runCmsWrite(
		db,
		db
			.update(cmsCaptureCronPauses)
			.set({ drainedAtUnix: sql`${cmsCaptureCronPauses.drainedAtUnix}` })
			.where(
				and(
					eq(cmsCaptureCronPauses.siteId, input.siteId),
					eq(cmsCaptureCronPauses.slug, input.slug),
					eq(cmsCaptureCronPauses.captureId, input.captureId),
					isNotNull(cmsCaptureCronPauses.drainedAtUnix),
					sql`${cmsCaptureCronPauses.expiresAtUnix} > ${cmsEpochNow(db)} + 60`,
				),
			)
			.returning({ siteId: cmsCaptureCronPauses.siteId }),
	);
	return rows.length === 1;
}

export async function releaseCmsCaptureCronPause(
	db: DbQueryClient,
	input: CmsCaptureCronPauseParams,
): Promise<boolean> {
	const cmsCaptureCronPauses = coreTable(db, schemaCmsCaptureCronPauses);
	const pauseCondition = and(
		eq(cmsCaptureCronPauses.siteId, input.siteId),
		eq(cmsCaptureCronPauses.slug, input.slug),
		eq(cmsCaptureCronPauses.captureId, input.captureId),
		isNotNull(cmsCaptureCronPauses.drainedAtUnix),
		sql`${cmsCaptureCronPauses.expiresAtUnix} > ${cmsEpochNow(db)}`,
	);
	const [, rows] = await runCmsWriteBatch(db, [
		buildDeletePausedCmsScheduledPermitsStatement(
			db,
			input.siteId,
			pauseCondition,
		),
		db
			.delete(cmsCaptureCronPauses)
			.where(pauseCondition)
			.returning({ siteId: cmsCaptureCronPauses.siteId }),
	]);
	if (rows.length === 1) return true;
	// A write response can be lost after the exact row was deleted. Replaying the
	// Workflow release must succeed only if no replacement owns this site.
	const remaining = await db
		.select({ siteId: cmsCaptureCronPauses.siteId })
		.from(cmsCaptureCronPauses)
		.where(eq(cmsCaptureCronPauses.siteId, input.siteId))
		.limit(1);
	return remaining.length === 0;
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

/**
 * A different generation cannot replace an existing close. A failed restore
 * therefore stays closed until the exact generation and capture are released.
 */
export async function closeCmsRestoreFence(
	db: DbQueryClient,
	input: CmsRestoreFenceParams,
): Promise<boolean> {
	const cmsSites = coreTable(db, schemaCmsSites);
	const cmsRestoreFences = coreTable(db, schemaCmsRestoreFences);
	const insertFence = db
		.insert(cmsRestoreFences)
		.select(
			db
				.select({
					siteId: cmsSites.id,
					slug: cmsSites.slug,
					generation: sql<string>`${input.generation}`.as("generation"),
					captureId: sql<string>`${input.captureId}`.as("capture_id"),
					restoreEpoch: cmsSites.restoreEpoch,
				})
				.from(cmsSites).where(sql`${cmsSites.id} = ${input.siteId}
					AND ${cmsSites.slug} = ${input.slug}
					AND ${cmsSites.status} = 'active'
					AND NOT EXISTS (
						SELECT 1 FROM cms_deprovision_operations AS operation
						WHERE operation.id = ${cmsSites.id}
					)`),
		)
		.onConflictDoNothing({ target: cmsRestoreFences.siteId })
		.returning({ siteId: cmsRestoreFences.siteId });
	const rotateEpoch = db
		.update(cmsSites)
		.set({ restoreEpoch: sql`${cmsSites.restoreEpoch} + 1` })
		.where(sql`${cmsSites.id} = ${input.siteId}
			AND ${cmsSites.slug} = ${input.slug}
			AND EXISTS (
				SELECT 1 FROM cms_restore_fences AS fence
				WHERE fence.site_id = ${cmsSites.id}
					AND fence.slug = ${cmsSites.slug}
					AND fence.generation = ${input.generation}
					AND fence.capture_id = ${input.captureId}
					AND fence.restore_epoch = ${cmsSites.restoreEpoch}
			)`)
		.returning({ siteId: cmsSites.id });
	const [inserted, rotated] = await runCmsWriteBatch(db, [
		insertFence,
		rotateEpoch,
	]);
	if (inserted.length !== rotated.length)
		throw new Error("CMS restore fence epoch rotation was not atomic");
	return inserted.length === 1;
}

export interface CmsRestoreFenceStateResult {
	fence: CmsRestoreFenceRow | null;
	inFlight: number;
}

/** Pin an invocation to the site's current admission generation. */
export async function getCmsRestoreEpoch(
	db: DbQueryClient,
	input: CmsRestoreSiteParams,
): Promise<number | null> {
	const cmsSites = coreTable(db, schemaCmsSites);
	const [site] = await db
		.select({ restoreEpoch: cmsSites.restoreEpoch })
		.from(cmsSites)
		.where(and(eq(cmsSites.id, input.siteId), eq(cmsSites.slug, input.slug)))
		.limit(1);
	return site?.restoreEpoch ?? null;
}

/** Deprovision drains by immutable site ID, including permits entered under an older slug. */
export async function countCmsRestorePermitsForSite(
	db: DbQueryClient,
	siteId: string,
): Promise<number> {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	await deleteExpiredCmsRestorePermitLeases(db, { siteId, limit: 1_000 });
	const [permits] = await db
		.select({ inFlight: count() })
		.from(cmsRestorePermits)
		.where(eq(cmsRestorePermits.siteId, siteId));
	return permits?.inFlight ?? 0;
}

/** Administrative claims are not revocable: unknown provider outcomes block restore. */
export async function countCmsRestoreAdministrativePermitsForSite(
	db: DbQueryClient,
	siteId: string,
): Promise<number> {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const [permits] = await db
		.select({ inFlight: count() })
		.from(cmsRestorePermits)
		.where(
			and(
				eq(cmsRestorePermits.siteId, siteId),
				sql`${cmsRestorePermits.id} LIKE 'admin:%'`,
			),
		);
	return permits?.inFlight ?? 0;
}

/** After coordinated epoch closure and restore verification, remove runtime
 * leftovers before releasing the fence. Administrative claims stay intact. */
export async function deleteCmsRestoreRuntimePermits(
	db: DbQueryClient,
	input: CmsRestoreFenceParams,
): Promise<number> {
	const cmsSites = coreTable(db, schemaCmsSites);
	const cmsRestoreFences = coreTable(db, schemaCmsRestoreFences);
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const rows = await runCmsWrite(
		db,
		db
			.delete(cmsRestorePermits)
			.where(
				and(
					eq(cmsRestorePermits.siteId, input.siteId),
					sql`${cmsRestorePermits.id} NOT LIKE 'admin:%'`,
					exists(
						db
							.select({ one: sql`1` })
							.from(cmsRestoreFences)
							.innerJoin(cmsSites, eq(cmsSites.id, cmsRestoreFences.siteId))
							.where(
								and(
									eq(cmsRestoreFences.siteId, input.siteId),
									eq(cmsRestoreFences.slug, input.slug),
									eq(cmsRestoreFences.generation, input.generation),
									eq(cmsRestoreFences.captureId, input.captureId),
									eq(cmsSites.slug, input.slug),
									isNotNull(cmsRestoreFences.restoreEpoch),
									gt(cmsSites.restoreEpoch, cmsRestoreFences.restoreEpoch),
									gt(cmsSites.restoreEpoch, cmsRestorePermits.restoreEpoch),
								),
							),
					),
				),
			)
			.returning({ id: cmsRestorePermits.id }),
	);
	return rows.length;
}

/**
 * Explicit reconciliation after a restore close has rotated the epoch. Nested
 * or historical permits for this immutable site prevent reclaim, regardless
 * of their slug; neither kind is ever deleted here.
 */
export async function reconcileCmsRestoreOuterPermits(
	db: DbQueryClient,
	input: CmsRestoreFenceParams,
): Promise<number> {
	const cmsSites = coreTable(db, schemaCmsSites);
	const cmsRestoreFences = coreTable(db, schemaCmsRestoreFences);
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const blocker = alias(cmsRestorePermits, "blocker");
	const rows = await runCmsWrite(
		db,
		db
			.delete(cmsRestorePermits)
			.where(
				and(
					eq(cmsRestorePermits.siteId, input.siteId),
					eq(cmsRestorePermits.slug, input.slug),
					eq(cmsRestorePermits.kind, "outer"),
					// Leased holders may still be executing; only the expiry sweep owns them.
					sql`${cmsRestorePermits.id} NOT LIKE 'lease:v1:%'`,
					exists(
						db
							.select({ one: sql`1` })
							.from(cmsRestoreFences)
							.innerJoin(cmsSites, eq(cmsSites.id, cmsRestoreFences.siteId))
							.where(
								and(
									eq(cmsRestoreFences.siteId, input.siteId),
									eq(cmsRestoreFences.slug, input.slug),
									eq(cmsRestoreFences.generation, input.generation),
									eq(cmsRestoreFences.captureId, input.captureId),
									isNotNull(cmsRestoreFences.restoreEpoch),
									eq(cmsSites.slug, input.slug),
									gt(cmsSites.restoreEpoch, cmsRestoreFences.restoreEpoch),
									gt(cmsSites.restoreEpoch, cmsRestorePermits.restoreEpoch),
								),
							),
					),
					notExists(
						db
							.select({ one: sql`1` })
							.from(blocker)
							.where(
								and(
									eq(blocker.siteId, input.siteId),
									eq(blocker.kind, "nested"),
								),
							),
					),
				),
			)
			.returning({ id: cmsRestorePermits.id }),
	);
	return rows.length;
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
	/** Override the sweep clock for deterministic cutoff verification. */
	now?: string;
}

// One-time retirement boundary accepted for the pre-lease runtime rollout.
const CMS_LEGACY_PERMIT_CUTOFF = "2026-11-21 06:00:00";

function legacyPermitCandidate(db: DbQueryClient, now: string) {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	return and(
		sql`${cmsDateTime(db, now)} >= ${cmsDateTime(db, CMS_LEGACY_PERMIT_CUTOFF, 86400)}`,
		sql`${cmsRestorePermits.enteredAt} < ${CMS_LEGACY_PERMIT_CUTOFF}`,
		sql`${cmsRestorePermits.id} NOT LIKE 'lease:v1:%'`,
		sql`${cmsRestorePermits.id} NOT LIKE 'admin:%'`,
		inArray(cmsRestorePermits.kind, ["outer", "nested", "scheduled"]),
	);
}

/** Failed teardown remains unfinished until reconciliation succeeds. Recovery
 * writes are protected by their durable fence or capture pause. */
function siteHasUnfinishedPermitOperation(db: DbQueryClient) {
	const cmsDeprovisionOperations = coreTable(
		db,
		schemaCmsDeprovisionOperations,
	);
	const cmsCaptureCronPauses = coreTable(db, schemaCmsCaptureCronPauses);
	const cmsRestoreFences = coreTable(db, schemaCmsRestoreFences);
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	return or(
		exists(
			db
				.select({ one: sql`1` })
				.from(cmsDeprovisionOperations)
				.where(
					and(
						eq(cmsDeprovisionOperations.id, cmsRestorePermits.siteId),
						sql`${cmsDeprovisionOperations.status} != 'succeeded'`,
					),
				),
		),
		exists(
			db
				.select({ one: sql`1` })
				.from(cmsRestoreFences)
				.where(eq(cmsRestoreFences.siteId, cmsRestorePermits.siteId)),
		),
		exists(
			db
				.select({ one: sql`1` })
				.from(cmsCaptureCronPauses)
				.where(eq(cmsCaptureCronPauses.siteId, cmsRestorePermits.siteId)),
		),
	)!;
}

export async function listCmsLegacyPermitSkippedSites(
	db: DbQueryClient,
	now = "now",
) {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	return db
		.selectDistinct({ siteId: cmsRestorePermits.siteId })
		.from(cmsRestorePermits)
		.where(
			and(legacyPermitCandidate(db, now), siteHasUnfinishedPermitOperation(db)),
		)
		.orderBy(cmsRestorePermits.siteId)
		.limit(1_000);
}

function expiredPermit(db: DbQueryClient, now: string) {
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	return or(
		and(
			sql`${cmsRestorePermits.id} LIKE 'lease:v1:%'`,
			sql`${cmsRestorePermits.enteredAt} <= ${cmsDateTime(db, now, -CMS_RESTORE_LEASE_SECONDS)}`,
		),
		and(
			legacyPermitCandidate(db, now),
			sql`NOT (${siteHasUnfinishedPermitOperation(db)})`,
		),
	);
}

/** Leased holders abort before expiry. Legacy holders use the accepted
 * one-time retirement boundary; administrative claims never expire by age.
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

/** Administrative drain read; unknown permit owners continue to block the drain. */
export async function getCmsRestoreFenceState(
	db: DbQueryClient,
	input: CmsRestoreSiteParams,
): Promise<CmsRestoreFenceStateResult> {
	const cmsRestoreFences = coreTable(db, schemaCmsRestoreFences);
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	await deleteExpiredCmsRestorePermitLeases(db, {
		siteId: input.siteId,
		limit: 1_000,
	});
	const [fence] = await db
		.select()
		.from(cmsRestoreFences)
		.where(
			and(
				eq(cmsRestoreFences.siteId, input.siteId),
				eq(cmsRestoreFences.slug, input.slug),
			),
		)
		.limit(1);
	const [permits] = await db
		.select({ inFlight: count() })
		.from(cmsRestorePermits)
		.where(
			and(
				eq(cmsRestorePermits.siteId, input.siteId),
				eq(cmsRestorePermits.slug, input.slug),
			),
		);
	return { fence: fence ?? null, inFlight: permits?.inFlight ?? 0 };
}

/** Exact-generation, exact-capture release is refused until all permits leave. */
export async function releaseCmsRestoreFence(
	db: DbQueryClient,
	input: CmsRestoreFenceParams,
): Promise<boolean> {
	const cmsRestoreFences = coreTable(db, schemaCmsRestoreFences);
	const cmsRestorePermits = coreTable(db, schemaCmsRestorePermits);
	const rows = await runCmsWrite(
		db,
		db
			.delete(cmsRestoreFences)
			.where(
				and(
					eq(cmsRestoreFences.siteId, input.siteId),
					eq(cmsRestoreFences.slug, input.slug),
					eq(cmsRestoreFences.generation, input.generation),
					eq(cmsRestoreFences.captureId, input.captureId),
					notExists(
						db
							.select({ one: sql`1` })
							.from(cmsRestorePermits)
							.where(eq(cmsRestorePermits.siteId, input.siteId)),
					),
				),
			)
			.returning({ siteId: cmsRestoreFences.siteId }),
	);
	return rows.length === 1;
}
