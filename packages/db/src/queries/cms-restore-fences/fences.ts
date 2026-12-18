import {
	and,
	count,
	eq,
	exists,
	gt,
	isNotNull,
	notExists,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	cmsRestoreFences as schemaCmsRestoreFences,
	cmsRestorePermits as schemaCmsRestorePermits,
	type CmsRestoreFenceRow,
} from "../../schema/cms-restore-fences";
import { cmsSites as schemaCmsSites } from "../../schema/cms-sites";
import { runCmsWrite, runCmsWriteBatch } from "../cms-write-batch";
import { deleteExpiredCmsRestorePermitLeases } from "./leases";
import type { CmsRestoreSiteParams } from "./site-guards";

export interface CmsRestoreFenceParams extends CmsRestoreSiteParams {
	generation: string;
	captureId: string;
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
