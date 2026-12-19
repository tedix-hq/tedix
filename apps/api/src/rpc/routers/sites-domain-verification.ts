import {
	activateCmsDomainClaim,
	activateCmsWwwAliasClaim,
} from "@tedix/db/queries/cms-domain-claims/activation";
import {
	beginCmsDomainProvisioning,
	finishCmsDomainProvisioning,
} from "@tedix/db/queries/cms-domain-claims/provisioning";
import {
	getCmsDomainClaimForSite,
	listCmsDomainClaimsForSite,
} from "@tedix/db/queries/cms-domain-claims/records";
import {
	beginRemovingReplacedCmsDomainClaim,
	removeCmsDomainClaim,
} from "@tedix/db/queries/cms-domain-claims/removal";
import { getCmsSiteByIdForOrganization } from "@tedix/db/queries/cms-sites/records";
import {
	cmsCustomHostnameTarget,
	createCmsCustomHostname,
	deleteCmsCustomHostname,
	findCmsCustomHostname,
	getCmsCustomHostname,
	isCmsCustomHostnameReady,
	verifyCmsDnsChallenge,
	verifyCmsDnsTarget,
	verifyCmsDnsZoneApex,
	type CmsCustomHostname,
} from "../../services/cms-custom-hostnames";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { cmsDomainStatus, requireCmsDomainSite } from "./sites-domain-state";
import { authedSitesOs } from "./sites-shared";

async function cleanupReplacedCmsDomains(
	context: BaseContext,
	siteId: string,
	currentClaimId: string,
) {
	const organizationId = requireOrgId(context);
	const claims = await listCmsDomainClaimsForSite(context.db, {
		organizationId,
		siteId,
	});
	const current = claims.find((claim) => claim.id === currentClaimId);
	for (const old of claims.filter(
		(item) =>
			item.id !== currentClaimId &&
			!(
				item.kind === "www_alias" &&
				item.status === "active" &&
				current?.kind === "primary" &&
				item.hostname === `www.${current.hostname}`
			) &&
			(item.status === "active" || item.status === "removing"),
	)) {
		const key = { id: old.id, organizationId, siteId };
		const removing = await beginRemovingReplacedCmsDomainClaim(context.db, key);
		if (!removing) continue;
		if (removing.providerHostnameId)
			await deleteCmsCustomHostname(
				context.env,
				removing.providerHostnameId,
				removing.hostname,
			);
		await removeCmsDomainClaim(context.db, key);
	}
}

export const verifyCmsDomainProcedure = authedSitesOs.verifyCmsDomain
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		const site = await requireCmsDomainSite(context, input.siteId);
		const key = {
			id: input.claimId,
			organizationId: requireOrgId(context),
			siteId: site.id,
		};
		let claim = await getCmsDomainClaimForSite(context.db, key);
		if (!claim)
			throw createError(ErrorCodes.NOT_FOUND, "Domain claim not found");
		if (claim.status === "active") {
			const current = await getCmsSiteByIdForOrganization(context.db, {
				id: site.id,
				organizationId: key.organizationId,
			});
			if (
				current?.customDomain !==
				(claim.kind === "www_alias" ? claim.hostname.slice(4) : claim.hostname)
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"This domain is no longer the site's active hostname",
				);
			if (claim.kind === "primary")
				await cleanupReplacedCmsDomains(context, site.id, claim.id);
			return cmsDomainStatus(context, site.slug, claim);
		}
		if (
			(claim.status !== "pending" && claim.status !== "provisioning") ||
			claim.expiresAt <= new Date().toISOString()
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Domain claim expired or is being removed",
			);
		if (!(await verifyCmsDnsChallenge(claim.hostname, claim.verificationToken)))
			return cmsDomainStatus(context, site.slug, claim);
		const target = cmsCustomHostnameTarget(context.env, site.slug);
		if (
			!(await verifyCmsDnsTarget(claim.hostname, target)) &&
			(claim.kind === "www_alias" ||
				!(await verifyCmsDnsZoneApex(claim.hostname)))
		)
			return cmsDomainStatus(context, site.slug, claim);
		let provider: CmsCustomHostname | null;
		if (claim.providerHostnameId) {
			provider = await getCmsCustomHostname(
				context.env,
				claim.providerHostnameId,
			);
		} else {
			const lease = await beginCmsDomainProvisioning(context.db, key);
			if (!lease) {
				const current = await getCmsDomainClaimForSite(context.db, key);
				if (!current)
					throw createError(
						ErrorCodes.CONFLICT,
						"Domain claim changed during verification",
					);
				return cmsDomainStatus(context, site.slug, current);
			}
			provider = await findCmsCustomHostname(context.env, claim.hostname);
			if (!provider)
				provider = await createCmsCustomHostname(context.env, claim.hostname);
			if (provider.hostname.toLowerCase() !== claim.hostname)
				throw createError(
					ErrorCodes.CONFLICT,
					"Cloudflare hostname belongs to another claim",
				);
			claim = await finishCmsDomainProvisioning(context.db, {
				...key,
				providerHostnameId: provider.id,
				provisioningStartedAt: lease.updatedAt,
			});
			if (!claim)
				throw createError(
					ErrorCodes.CONFLICT,
					"Domain claim changed during verification",
				);
		}
		if (!provider)
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				"Cloudflare hostname is missing",
			);
		provider = await getCmsCustomHostname(context.env, provider.id);
		if (!provider || !isCmsCustomHostnameReady(provider))
			return cmsDomainStatus(context, site.slug, claim, provider);
		const activated =
			claim.kind === "www_alias"
				? await activateCmsWwwAliasClaim(context.db, key)
				: await activateCmsDomainClaim(context.db, key);
		if (!activated)
			throw createError(
				ErrorCodes.CONFLICT,
				"Domain claim changed during activation",
			);
		if (claim.kind === "primary")
			await cleanupReplacedCmsDomains(context, site.id, claim.id);
		return cmsDomainStatus(context, site.slug, activated, provider);
	});
