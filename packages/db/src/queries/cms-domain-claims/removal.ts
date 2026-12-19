import { and, eq, exists, isNull, ne, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	cmsDomainClaims as schemaCmsDomainClaims,
	type CmsDomainClaimRow,
} from "../../schema/cms-domain-claims";
import { cmsSites as schemaCmsSites } from "../../schema/cms-sites";
import { runCmsWrite, runCmsWriteBatch } from "../cms-write-batch";
import { PROVISIONING_STALE_MS } from "./provisioning";
import { getCmsDomainClaimForSite } from "./records";
import type { CmsDomainClaimKey } from "./types";

/** Stop routing immediately; provider deletion and final row removal may retry. */
export async function beginRemovingCmsDomainClaim(
	db: DbQueryClient,
	input: CmsDomainClaimKey,
	now = new Date(),
): Promise<CmsDomainClaimRow | null> {
	const cmsDomainClaims = coreTable(db, schemaCmsDomainClaims);
	const cmsSites = coreTable(db, schemaCmsSites);
	const claim = await getCmsDomainClaimForSite(db, input);
	if (!claim) return null;
	if (claim.status === "removing" || claim.status === "removing_provisioning")
		return claim;
	const timestamp = now.toISOString();
	const staleBefore = new Date(
		now.getTime() - PROVISIONING_STALE_MS,
	).toISOString();
	if (claim.status === "provisioning" && claim.updatedAt > staleBefore)
		return null;
	const removingStatus =
		claim.status === "provisioning" && !claim.providerHostnameId
			? "removing_provisioning"
			: "removing";
	const [claimRows] = await runCmsWriteBatch(db, [
		db
			.update(cmsDomainClaims)
			.set({ status: removingStatus, updatedAt: timestamp })
			.where(
				and(
					eq(cmsDomainClaims.id, input.id),
					eq(cmsDomainClaims.organizationId, input.organizationId),
					eq(cmsDomainClaims.siteId, input.siteId),
					eq(cmsDomainClaims.status, claim.status),
					...(claim.status === "provisioning"
						? [sql`${cmsDomainClaims.updatedAt} <= ${staleBefore}`]
						: []),
				),
			)
			.returning(),
		db
			.update(cmsSites)
			.set({
				customDomain: null,
				canonicalUrl: sql<string>`'https://' || ${cmsSites.slug} || '.cms.tedix.dev'`,
				updatedAt: timestamp,
			})
			.where(
				and(
					eq(cmsSites.id, input.siteId),
					eq(cmsSites.organizationId, input.organizationId),
					eq(cmsSites.customDomain, claim.hostname),
					exists(
						db
							.select({ id: cmsDomainClaims.id })
							.from(cmsDomainClaims)
							.where(
								and(
									eq(cmsDomainClaims.id, input.id),
									eq(cmsDomainClaims.organizationId, input.organizationId),
									eq(cmsDomainClaims.siteId, input.siteId),
									or(
										eq(cmsDomainClaims.status, "removing"),
										eq(cmsDomainClaims.status, "removing_provisioning"),
									),
								),
							),
					),
				),
			),
	]);
	return claimRows[0] ?? null;
}

/** Retire only a superseded claim; never unset or delete the live hostname. */
export async function beginRemovingReplacedCmsDomainClaim(
	db: DbQueryClient,
	input: CmsDomainClaimKey,
): Promise<CmsDomainClaimRow | null> {
	const cmsDomainClaims = coreTable(db, schemaCmsDomainClaims);
	const cmsSites = coreTable(db, schemaCmsSites);
	const [claim] = await runCmsWrite(
		db,
		db
			.update(cmsDomainClaims)
			.set({ status: "removing", updatedAt: new Date().toISOString() })
			.where(
				and(
					eq(cmsDomainClaims.id, input.id),
					eq(cmsDomainClaims.organizationId, input.organizationId),
					eq(cmsDomainClaims.siteId, input.siteId),
					or(
						eq(cmsDomainClaims.status, "active"),
						eq(cmsDomainClaims.status, "removing"),
					),
					exists(
						db
							.select({ id: cmsSites.id })
							.from(cmsSites)
							.where(
								and(
									eq(cmsSites.id, input.siteId),
									eq(cmsSites.organizationId, input.organizationId),
									or(
										isNull(cmsSites.customDomain),
										ne(cmsSites.customDomain, cmsDomainClaims.hostname),
									),
								),
							),
					),
				),
			)
			.returning(),
	);
	return claim ?? null;
}

export async function removeCmsDomainClaim(
	db: DbQueryClient,
	input: CmsDomainClaimKey,
): Promise<boolean> {
	const cmsDomainClaims = coreTable(db, schemaCmsDomainClaims);
	const deleted = await runCmsWrite(
		db,
		db
			.delete(cmsDomainClaims)
			.where(
				and(
					eq(cmsDomainClaims.id, input.id),
					eq(cmsDomainClaims.organizationId, input.organizationId),
					eq(cmsDomainClaims.siteId, input.siteId),
					or(
						eq(cmsDomainClaims.status, "removing"),
						eq(cmsDomainClaims.status, "removing_provisioning"),
					),
				),
			)
			.returning({ id: cmsDomainClaims.id }),
	);
	return deleted.length === 1;
}
