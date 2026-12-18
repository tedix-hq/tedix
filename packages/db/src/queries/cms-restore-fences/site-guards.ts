import { eq, notExists, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { cmsDeprovisionOperations as schemaCmsDeprovisionOperations } from "../../schema/cms-deprovision-operations";
import { cmsRestoreFences as schemaCmsRestoreFences } from "../../schema/cms-restore-fences";
import { cmsSites as schemaCmsSites } from "../../schema/cms-sites";

export interface CmsRestoreSiteParams {
	siteId: string;
	slug: string;
}

/** Correlated guard: the outer `cms_sites` row has no closed restore fence. */
export function siteHasNoFence(db: DbQueryClient) {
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
export function siteHasNoDeprovision(db: DbQueryClient) {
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
