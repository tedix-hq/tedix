import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	getCmsDomainClaimForSite,
	listCmsDomainClaimsForSite,
	reserveCmsDomainClaim,
} from "@tedix/db/queries/cms-domain-claims/records";
import {
	beginRemovingCmsDomainClaim,
	removeCmsDomainClaim,
} from "@tedix/db/queries/cms-domain-claims/removal";
import {
	getCmsSiteByHostname,
	updateCmsSiteDomain,
} from "@tedix/db/queries/cms-sites/records";
import {
	cmsDomainVerificationName,
	createCmsDomainVerificationToken,
	deleteCmsCustomHostname,
	findCmsCustomHostname,
	isPlatformHostname,
	verifyCmsDnsZoneApex,
} from "../../services/cms-custom-hostnames";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { cmsDomainStatus, requireCmsDomainSite } from "./sites-domain-state";
import { authedSitesOs, requireCmsSite } from "./sites-shared";

export const updateCmsDomainProcedure = authedSitesOs.updateCmsDomain
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		if (!isPlatformPrincipal(context))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Platform administrator required to change provisioned CMS routing",
			);
		if (input.customDomain && !isPlatformHostname(input.customDomain))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Customer domains need a domain claim: use beginCmsDomain and verifyCmsDomain",
			);
		const site = await requireCmsSite(context, input.siteId);
		const existing = input.customDomain
			? await getCmsSiteByHostname(context.db, input.customDomain)
			: null;
		if (existing && existing.id !== site.id)
			throw createError(
				ErrorCodes.CONFLICT,
				"CMS hostname already belongs to a site",
			);
		const canonicalUrl = `https://${input.customDomain ?? `${site.slug}.cms.tedix.dev`}`;
		const updated = await updateCmsSiteDomain(context.db, {
			id: site.id,
			organizationId: requireOrgId(context),
			customDomain: input.customDomain,
			canonicalUrl,
		});
		if (!updated) throw createError(ErrorCodes.NOT_FOUND, "CMS site not found");
		return {
			siteId: updated.id,
			slug: updated.slug,
			url: updated.canonicalUrl,
		};
	});

export const beginCmsDomainProcedure = authedSitesOs.beginCmsDomain
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		const site = await requireCmsDomainSite(context, input.siteId, false);
		const hostname = input.hostname.trim().toLowerCase().replace(/\.$/, "");
		try {
			cmsDomainVerificationName(hostname);
		} catch {
			throw createError(ErrorCodes.BAD_REQUEST, "Invalid custom hostname");
		}
		const redirectToApex = input.redirectToApex === true;
		if (redirectToApex) {
			if (!site.customDomain || hostname !== `www.${site.customDomain}`)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The www hostname must match this site's active apex domain",
				);
			const primary = await listCmsDomainClaimsForSite(context.db, {
				organizationId: requireOrgId(context),
				siteId: site.id,
			});
			if (
				!primary.some(
					(claim) =>
						claim.kind === "primary" &&
						claim.status === "active" &&
						claim.providerHostnameId &&
						claim.hostname === site.customDomain,
				) ||
				!(await verifyCmsDnsZoneApex(site.customDomain))
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"Verify the apex domain before adding its www redirect",
				);
		}
		if (site.customDomain !== hostname)
			await requireCmsDomainSite(context, input.siteId);
		const claims = await listCmsDomainClaimsForSite(context.db, {
			organizationId: requireOrgId(context),
			siteId: site.id,
		});
		const pending = claims.find(
			(claim) => claim.status === "pending" || claim.status === "provisioning",
		);
		if (pending) {
			if (
				pending.hostname !== hostname ||
				pending.kind !== (redirectToApex ? "www_alias" : "primary")
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"Finish or remove the pending domain claim first",
				);
			return cmsDomainStatus(context, site.slug, pending);
		}
		const active = claims.find(
			(claim) =>
				claim.status === "active" &&
				claim.hostname === hostname &&
				claim.kind === (redirectToApex ? "www_alias" : "primary"),
		);
		if (active && redirectToApex)
			return cmsDomainStatus(context, site.slug, active);
		if (active)
			throw createError(
				ErrorCodes.CONFLICT,
				"This hostname is already active for the site",
			);
		const claim = await reserveCmsDomainClaim(context.db, {
			id: crypto.randomUUID(),
			organizationId: requireOrgId(context),
			siteId: site.id,
			hostname,
			kind: redirectToApex ? "www_alias" : "primary",
			verificationToken: createCmsDomainVerificationToken(),
			expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
		});
		if (!claim)
			throw createError(
				ErrorCodes.CONFLICT,
				"Hostname is already claimed or unavailable",
			);
		return cmsDomainStatus(context, site.slug, claim);
	});

export const getCmsDomainProcedure = authedSitesOs.getCmsDomain
	.use(withAuthorization("settings:manage", "mcp:content.read"))
	.handler(async ({ input, context }) => {
		const routedSite = await requireCmsSite(context, input.siteId);
		if (
			routedSite.customDomain !== null &&
			isPlatformHostname(routedSite.customDomain)
		)
			return null;
		const site = await requireCmsDomainSite(context, input.siteId, false);
		const claims = await listCmsDomainClaimsForSite(context.db, {
			organizationId: requireOrgId(context),
			siteId: site.id,
		});
		const relevant = claims.filter(
			(item) =>
				item.kind === (input.redirectToApex ? "www_alias" : "primary") &&
				(!input.redirectToApex || item.hostname === `www.${site.customDomain}`),
		);
		const claim =
			relevant.find(
				(item) => item.status === "pending" || item.status === "provisioning",
			) ??
			relevant.find((item) => item.status === "active") ??
			relevant.find(
				(item) =>
					item.status === "removing" || item.status === "removing_provisioning",
			);
		return claim ? cmsDomainStatus(context, site.slug, claim) : null;
	});

export const removeCmsDomainProcedure = authedSitesOs.removeCmsDomain
	.use(withAuthorization("settings:manage", "mcp:content.admin"))
	.handler(async ({ input, context }) => {
		const site = await requireCmsDomainSite(context, input.siteId, false);
		const key = {
			id: input.claimId,
			organizationId: requireOrgId(context),
			siteId: site.id,
		};
		const before = await getCmsDomainClaimForSite(context.db, key);
		if (!before)
			throw createError(ErrorCodes.NOT_FOUND, "Domain claim not found");
		if (before.kind === "primary") {
			const claims = await listCmsDomainClaimsForSite(context.db, {
				organizationId: key.organizationId,
				siteId: site.id,
			});
			for (const alias of claims.filter(
				(item) =>
					item.kind === "www_alias" &&
					item.hostname === `www.${before.hostname}`,
			))
				await removeCmsDomainWithProvider(context, {
					...key,
					id: alias.id,
				});
		}
		return { removed: await removeCmsDomainWithProvider(context, key) };
	});

async function removeCmsDomainWithProvider(
	context: BaseContext,
	key: { id: string; organizationId: string; siteId: string },
) {
	const claim = await beginRemovingCmsDomainClaim(context.db, key);
	if (!claim)
		throw createError(
			ErrorCodes.CONFLICT,
			"Domain provisioning is in progress; retry shortly",
		);
	if (claim.providerHostnameId)
		await deleteCmsCustomHostname(
			context.env,
			claim.providerHostnameId,
			claim.hostname,
		);
	else if (claim.status === "removing_provisioning") {
		const provider = await findCmsCustomHostname(context.env, claim.hostname);
		if (provider)
			await deleteCmsCustomHostname(context.env, provider.id, claim.hostname);
	}
	return removeCmsDomainClaim(context.db, key);
}
