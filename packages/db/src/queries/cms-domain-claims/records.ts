import {
	and,
	eq,
	exists,
	isNotNull,
	ne,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	cmsDomainClaims as schemaCmsDomainClaims,
	type CmsDomainClaimRow,
} from "../../schema/cms-domain-claims";
import { cmsSites as schemaCmsSites } from "../../schema/cms-sites";
import { runCmsWrite } from "../cms-write-batch";
import type { CmsDomainClaimKey, ReserveCmsDomainClaimParams } from "./types";

/** Atomic reservation; a hostname routed by another site blocks a new claim. */
export async function reserveCmsDomainClaim(
	db: DbQueryClient,
	input: ReserveCmsDomainClaimParams,
): Promise<CmsDomainClaimRow | null> {
	const cmsDomainClaims = coreTable(db, schemaCmsDomainClaims);
	const cmsSites = coreTable(db, schemaCmsSites);
	const hostname = input.hostname.toLowerCase();
	const kind = input.kind ?? "primary";
	if (kind === "www_alias" && !hostname.startsWith("www.")) return null;
	const now = new Date().toISOString();
	const existingSite = alias(cmsSites, "existing_cms_site");
	const existingClaim = alias(cmsDomainClaims, "existing_cms_domain_claim");
	const [claim] = await runCmsWrite(
		db,
		db
			.insert(cmsDomainClaims)
			.select(
				db
					.select({
						id: sql<string>`${input.id}`.as("id"),
						organizationId: cmsSites.organizationId,
						siteId: cmsSites.id,
						hostname: sql<string>`${hostname}`.as("hostname"),
						kind: sql<"primary" | "www_alias">`${kind}`.as("kind"),
						verificationToken: sql<string>`${input.verificationToken}`.as(
							"verification_token",
						),
						providerHostnameId: sql<string | null>`NULL`.as(
							"provider_hostname_id",
						),
						status: sql<"pending">`'pending'`.as("status"),
						expiresAt: sql<string>`${input.expiresAt}`.as("expires_at"),
						createdAt: sql<string>`${now}`.as("created_at"),
						updatedAt: sql<string>`${now}`.as("updated_at"),
					})
					.from(cmsSites)
					.where(
						and(
							eq(cmsSites.id, input.siteId),
							eq(cmsSites.organizationId, input.organizationId),
							eq(cmsSites.status, "active"),
							...(kind === "www_alias"
								? [
										isNotNull(cmsSites.customDomain),
										sql`${hostname} = 'www.' || ${cmsSites.customDomain}`,
										exists(
											db
												.select({ id: existingClaim.id })
												.from(existingClaim)
												.where(
													and(
														eq(
															existingClaim.organizationId,
															input.organizationId,
														),
														eq(existingClaim.siteId, input.siteId),
														eq(existingClaim.kind, "primary"),
														eq(existingClaim.status, "active"),
														isNotNull(existingClaim.providerHostnameId),
														eq(existingClaim.hostname, cmsSites.customDomain),
													),
												),
										),
									]
								: []),
							notExists(
								db
									.select({ id: existingClaim.id })
									.from(existingClaim)
									.where(
										and(
											eq(existingClaim.siteId, input.siteId),
											or(
												eq(existingClaim.status, "pending"),
												eq(existingClaim.status, "provisioning"),
											),
										),
									),
							),
							notExists(
								db
									.select({ id: existingSite.id })
									.from(existingSite)
									.where(
										and(
											eq(existingSite.customDomain, hostname),
											ne(existingSite.id, input.siteId),
										),
									),
							),
						),
					),
			)
			.onConflictDoNothing()
			.returning(),
	);
	return claim ?? null;
}

export async function getCmsDomainClaimForSite(
	db: DbQueryClient,
	key: CmsDomainClaimKey,
): Promise<CmsDomainClaimRow | null> {
	const cmsDomainClaims = coreTable(db, schemaCmsDomainClaims);
	const [claim] = await db
		.select()
		.from(cmsDomainClaims)
		.where(
			and(
				eq(cmsDomainClaims.id, key.id),
				eq(cmsDomainClaims.organizationId, key.organizationId),
				eq(cmsDomainClaims.siteId, key.siteId),
			),
		)
		.limit(1);
	return claim ?? null;
}

export async function listCmsDomainClaimsForSite(
	db: DbQueryClient,
	key: Pick<CmsDomainClaimKey, "organizationId" | "siteId">,
): Promise<CmsDomainClaimRow[]> {
	const cmsDomainClaims = coreTable(db, schemaCmsDomainClaims);
	return db
		.select()
		.from(cmsDomainClaims)
		.where(
			and(
				eq(cmsDomainClaims.organizationId, key.organizationId),
				eq(cmsDomainClaims.siteId, key.siteId),
			),
		);
}
