import {
	assertCustomHostname,
	assertOsHostname,
	createCmsCustomHostname,
	type CmsCustomHostname,
	type CmsCustomHostnameEnv,
} from "./cms-custom-hostnames";

/** Private ops supplies the OS SaaS target and custom origin; the CMS fallback origin must not serve OS hosts. */
export interface OrganizationCustomHostnameEnv {
	CF_OS_SAAS_ZONE_ID?: string;
	CF_OS_HOSTNAMES_TOKEN?: string;
	CF_OS_SAAS_TARGET_DOMAIN?: string;
	CF_OS_CUSTOM_ORIGIN?: string;
}
interface OrganizationHostnameProviderConfig extends CmsCustomHostnameEnv {
	targetDomain: string;
	customOriginServer: string;
}
export function organizationHostnameProvider(
	env: OrganizationCustomHostnameEnv,
): OrganizationHostnameProviderConfig {
	const zoneId = env.CF_OS_SAAS_ZONE_ID?.trim();
	const token = env.CF_OS_HOSTNAMES_TOKEN?.trim();
	if (!zoneId || !/^[a-f0-9]{32}$/.test(zoneId) || !token)
		throw new Error(
			"Organization custom domains are not configured for this installation",
		);
	try {
		return {
			CF_CMS_SAAS_ZONE_ID: zoneId,
			CF_CMS_HOSTNAMES_TOKEN: token,
			targetDomain: assertOsHostname(env.CF_OS_SAAS_TARGET_DOMAIN ?? ""),
			customOriginServer: assertOsHostname(env.CF_OS_CUSTOM_ORIGIN ?? ""),
		};
	} catch {
		throw new Error(
			"Organization custom domains are not configured for this installation",
		);
	}
}
export function createOrganizationCustomHostname(
	provider: OrganizationHostnameProviderConfig,
	hostname: string,
): Promise<CmsCustomHostname> {
	return createCmsCustomHostname(provider, hostname, {
		customOriginServer: provider.customOriginServer,
	});
}
export function organizationDomainVerificationName(hostname: string) {
	return `_tedix-os.${assertCustomHostname(hostname)}`;
}
