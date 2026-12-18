import { and, eq, exists, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	cmsCaptureCronPauses as schemaCmsCaptureCronPauses,
	cmsRestorePermits as schemaCmsRestorePermits,
} from "../../schema/cms-restore-fences";
import { cmsSites as schemaCmsSites } from "../../schema/cms-sites";
import { cmsEpochNow, runCmsWrite, runCmsWriteBatch } from "../cms-write-batch";
import {
	siteHasNoDeprovision,
	siteHasNoFence,
	type CmsRestoreSiteParams,
} from "./site-guards";

export interface CmsCaptureCronPauseParams extends CmsRestoreSiteParams {
	captureId: string;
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
