import type { getCmsDomainClaimForSite } from "@tedix/db/queries/cms-domain-claims/records";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getOrganizationFeatures } from "@tedix/db/queries/organizations/features";
import {
	cmsCustomHostnameTarget,
	cmsDomainVerificationName,
	getCmsCustomHostname,
	isPlatformHostname,
	verifyCmsDnsZoneApex,
	type CmsCustomHostname,
} from "../../services/cms-custom-hostnames";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireCmsSite } from "./sites-shared";

export async function requireCmsDomainSite(
	context: BaseContext,
	siteId: string,
	requireEntitlement = true,
) {
	const site = await requireCmsSite(context, siteId);
	if (site.customDomain !== null && isPlatformHostname(site.customDomain))
		throw createError(
			ErrorCodes.CONFLICT,
			"Platform domains use platform routing and do not need a domain claim",
		);
	if (site.status !== "active")
		throw createError(
			ErrorCodes.CONFLICT,
			"Restore the CMS site before managing its domain",
		);
	const organizationId = requireOrgId(context);
	const organization = await getOrganizationById(context.db, organizationId);
	if (!organization)
		throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
	const features = await getOrganizationFeatures(context.db, organizationId);
	if (
		requireEntitlement &&
		!(features?.customDomain ?? organization.features?.customDomain ?? false)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Custom domains are not enabled for this organization",
		);
	if (!context.env.CF_CMS_HOSTNAMES_TOKEN || !context.env.CF_CMS_SAAS_ZONE_ID)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"CMS custom-domain provisioning is not configured",
		);
	return site;
}

type CmsDomainClaim = NonNullable<
	Awaited<ReturnType<typeof getCmsDomainClaimForSite>>
>;

export async function cmsDomainStatus(
	context: BaseContext,
	siteSlug: string,
	claim: CmsDomainClaim,
	provider?: CmsCustomHostname | null,
) {
	const hostname =
		provider ??
		(claim.providerHostnameId
			? await getCmsCustomHostname(context.env, claim.providerHostnameId)
			: null);
	const validationRecords: Array<{
		type: "TXT" | "CNAME";
		name: string;
		value: string;
	}> = [];
	if (
		hostname?.ownership_verification?.name &&
		hostname.ownership_verification.value
	)
		validationRecords.push({
			type: "TXT",
			name: hostname.ownership_verification.name,
			value: hostname.ownership_verification.value,
		});
	for (const record of hostname?.ssl?.validation_records ?? []) {
		if (record.txt_name && record.txt_value)
			validationRecords.push({
				type: "TXT",
				name: record.txt_name,
				value: record.txt_value,
			});
		else if (record.cname && record.cname_target)
			validationRecords.push({
				type: "CNAME",
				name: record.cname,
				value: record.cname_target,
			});
	}
	const isZoneApex =
		claim.kind === "primary" &&
		claim.status === "active" &&
		(await verifyCmsDnsZoneApex(claim.hostname).catch(() => false));
	return {
		claimId: claim.id,
		hostname: claim.hostname,
		status:
			claim.status === "removing_provisioning"
				? ("removing" as const)
				: claim.status,
		txtName: cmsDomainVerificationName(claim.hostname),
		txtValue: claim.verificationToken,
		cnameTarget: cmsCustomHostnameTarget(context.env, siteSlug),
		providerStatus: hostname?.status ?? null,
		sslStatus: hostname?.ssl?.status ?? null,
		validationRecords,
		isZoneApex,
	};
}
