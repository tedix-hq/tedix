import { and, eq, exists, gt, isNull, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	cmsDomainClaims as schemaCmsDomainClaims,
	type CmsDomainClaimRow,
} from "../../schema/cms-domain-claims";
import { cmsSites as schemaCmsSites } from "../../schema/cms-sites";
import { runCmsWrite } from "../cms-write-batch";
import type { CmsDomainClaimKey } from "./types";

export const PROVISIONING_STALE_MS = 5 * 60 * 1000;

/** Reserve one provider mutation; removal waits for this lease to finish. */
export async function beginCmsDomainProvisioning(
	db: DbQueryClient,
	input: CmsDomainClaimKey,
	now = new Date(),
): Promise<CmsDomainClaimRow | null> {
	const cmsDomainClaims = coreTable(db, schemaCmsDomainClaims);
	const cmsSites = coreTable(db, schemaCmsSites);
	const timestamp = now.toISOString();
	const staleBefore = new Date(
		now.getTime() - PROVISIONING_STALE_MS,
	).toISOString();
	const [claim] = await runCmsWrite(
		db,
		db
			.update(cmsDomainClaims)
			.set({ status: "provisioning", updatedAt: timestamp })
			.where(
				and(
					eq(cmsDomainClaims.id, input.id),
					eq(cmsDomainClaims.organizationId, input.organizationId),
					eq(cmsDomainClaims.siteId, input.siteId),
					or(
						eq(cmsDomainClaims.status, "pending"),
						and(
							eq(cmsDomainClaims.status, "provisioning"),
							sql`${cmsDomainClaims.updatedAt} <= ${staleBefore}`,
						),
					),
					isNull(cmsDomainClaims.providerHostnameId),
					gt(cmsDomainClaims.expiresAt, timestamp),
					exists(
						db
							.select({ id: cmsSites.id })
							.from(cmsSites)
							.where(
								and(
									eq(cmsSites.id, input.siteId),
									eq(cmsSites.organizationId, input.organizationId),
									eq(cmsSites.status, "active"),
								),
							),
					),
				),
			)
			.returning(),
	);
	return claim ?? null;
}

/** Bind the provider identity even if deprovision paused the site meanwhile. */
export async function finishCmsDomainProvisioning(
	db: DbQueryClient,
	input: CmsDomainClaimKey & {
		providerHostnameId: string;
		provisioningStartedAt: string;
	},
): Promise<CmsDomainClaimRow | null> {
	const cmsDomainClaims = coreTable(db, schemaCmsDomainClaims);
	const [claim] = await runCmsWrite(
		db,
		db
			.update(cmsDomainClaims)
			.set({
				providerHostnameId: input.providerHostnameId,
				status: "pending",
				updatedAt: new Date().toISOString(),
			})
			.where(
				and(
					eq(cmsDomainClaims.id, input.id),
					eq(cmsDomainClaims.organizationId, input.organizationId),
					eq(cmsDomainClaims.siteId, input.siteId),
					eq(cmsDomainClaims.status, "provisioning"),
					eq(cmsDomainClaims.updatedAt, input.provisioningStartedAt),
					or(
						isNull(cmsDomainClaims.providerHostnameId),
						eq(cmsDomainClaims.providerHostnameId, input.providerHostnameId),
					),
				),
			)
			.returning(),
	);
	return claim ?? null;
}
