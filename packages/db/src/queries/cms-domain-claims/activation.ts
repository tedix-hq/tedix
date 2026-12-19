import { and, eq, exists, gt, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	cmsDomainClaims as schemaCmsDomainClaims,
	type CmsDomainClaimRow,
} from "../../schema/cms-domain-claims";
import { cmsSites as schemaCmsSites } from "../../schema/cms-sites";
import { runCmsWrite, runCmsWriteBatch } from "../cms-write-batch";
import { getCmsDomainClaimForSite } from "./records";
import type { CmsDomainClaimKey } from "./types";

/** Commit the verified claim and public route in one batch. */
export async function activateCmsDomainClaim(
	db: DbQueryClient,
	input: CmsDomainClaimKey,
): Promise<CmsDomainClaimRow | null> {
	const cmsDomainClaims = coreTable(db, schemaCmsDomainClaims);
	const cmsSites = coreTable(db, schemaCmsSites);
	const claim = await getCmsDomainClaimForSite(db, input);
	if (
		!claim ||
		claim.kind !== "primary" ||
		claim.status !== "pending" ||
		!claim.providerHostnameId
	)
		return null;
	const now = new Date().toISOString();
	const currentClaim = exists(
		db
			.select({ id: cmsDomainClaims.id })
			.from(cmsDomainClaims)
			.where(
				and(
					eq(cmsDomainClaims.id, input.id),
					eq(cmsDomainClaims.organizationId, input.organizationId),
					eq(cmsDomainClaims.siteId, input.siteId),
					eq(cmsDomainClaims.hostname, claim.hostname),
					eq(cmsDomainClaims.status, "pending"),
					eq(cmsDomainClaims.kind, "primary"),
					isNotNull(cmsDomainClaims.providerHostnameId),
					gt(cmsDomainClaims.expiresAt, now),
				),
			),
	);
	const [siteRows, claimRows] = await runCmsWriteBatch(db, [
		db
			.update(cmsSites)
			.set({
				customDomain: claim.hostname,
				canonicalUrl: `https://${claim.hostname}`,
				updatedAt: now,
			})
			.where(
				and(
					eq(cmsSites.id, input.siteId),
					eq(cmsSites.organizationId, input.organizationId),
					eq(cmsSites.status, "active"),
					currentClaim,
				),
			)
			.returning({ id: cmsSites.id }),
		db
			.update(cmsDomainClaims)
			.set({ status: "active", updatedAt: now })
			.where(
				and(
					eq(cmsDomainClaims.id, input.id),
					eq(cmsDomainClaims.organizationId, input.organizationId),
					eq(cmsDomainClaims.siteId, input.siteId),
					eq(cmsDomainClaims.status, "pending"),
					eq(cmsDomainClaims.kind, "primary"),
					gt(cmsDomainClaims.expiresAt, now),
					exists(
						db
							.select({ id: cmsSites.id })
							.from(cmsSites)
							.where(
								and(
									eq(cmsSites.id, input.siteId),
									eq(cmsSites.organizationId, input.organizationId),
									eq(cmsSites.status, "active"),
									eq(cmsSites.customDomain, claim.hostname),
								),
							),
					),
				),
			)
			.returning(),
	]);
	return siteRows.length === 1 ? (claimRows[0] ?? null) : null;
}

/** Activate a verified www companion without changing the site's canonical route. */
export async function activateCmsWwwAliasClaim(
	db: DbQueryClient,
	input: CmsDomainClaimKey,
): Promise<CmsDomainClaimRow | null> {
	const cmsDomainClaims = coreTable(db, schemaCmsDomainClaims);
	const cmsSites = coreTable(db, schemaCmsSites);
	const now = new Date().toISOString();
	const primary = alias(cmsDomainClaims, "active_primary_claim");
	const [claim] = await runCmsWrite(
		db,
		db
			.update(cmsDomainClaims)
			.set({ status: "active", updatedAt: now })
			.where(
				and(
					eq(cmsDomainClaims.id, input.id),
					eq(cmsDomainClaims.organizationId, input.organizationId),
					eq(cmsDomainClaims.siteId, input.siteId),
					eq(cmsDomainClaims.kind, "www_alias"),
					eq(cmsDomainClaims.status, "pending"),
					isNotNull(cmsDomainClaims.providerHostnameId),
					gt(cmsDomainClaims.expiresAt, now),
					exists(
						db
							.select({ id: cmsSites.id })
							.from(cmsSites)
							.where(
								and(
									eq(cmsSites.id, input.siteId),
									eq(cmsSites.organizationId, input.organizationId),
									eq(cmsSites.status, "active"),
									isNotNull(cmsSites.customDomain),
									sql`${cmsDomainClaims.hostname} = 'www.' || ${cmsSites.customDomain}`,
									exists(
										db
											.select({ id: primary.id })
											.from(primary)
											.where(
												and(
													eq(primary.organizationId, input.organizationId),
													eq(primary.siteId, input.siteId),
													eq(primary.kind, "primary"),
													eq(primary.status, "active"),
													isNotNull(primary.providerHostnameId),
													eq(primary.hostname, cmsSites.customDomain),
												),
											),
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
