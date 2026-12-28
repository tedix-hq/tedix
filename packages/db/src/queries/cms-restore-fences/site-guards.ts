import { eq, notExists, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	cmsDeprovisionOperations,
	cmsRestoreFences,
	cmsSites,
} from "../../schema-pg/tables/cms";

export interface CmsRestoreSiteParams {
	siteId: string;
	slug: string;
}

/** Correlated guard: the outer `cms_sites` row has no closed restore fence. */
export function siteHasNoFence(db: DbQueryClient) {
	return notExists(
		db
			.select({ one: sql`1` })
			.from(cmsRestoreFences)
			.where(eq(cmsRestoreFences.siteId, cmsSites.id)),
	);
}

/** Correlated guard: the outer `cms_sites` row has no deprovision reservation. */
export function siteHasNoDeprovision(db: DbQueryClient) {
	return notExists(
		db
			.select({ one: sql`1` })
			.from(cmsDeprovisionOperations)
			.where(eq(cmsDeprovisionOperations.id, cmsSites.id)),
	);
}
