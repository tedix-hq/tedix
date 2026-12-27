import { getOrganizationDomain } from "@tedix/db/queries/organization-domains";
import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import { requireOrgId } from "./org-scope";
import type { BaseContext } from "./orpc";

/**
 * The OS origins that serve the caller's organization, preferred one first: its
 * active custom domain, then its slug host. Empty when the installation has no
 * per-organization hosts, such as local development over http.
 */
export async function organizationOsOrigins(
	context: BaseContext,
): Promise<string[]> {
	const organizationId = requireOrgId(context);
	const [organization, domain] = await Promise.all([
		getOrganizationProfile(context.db, organizationId),
		getOrganizationDomain(context.db, organizationId),
	]);
	const origins: string[] = [];
	if (domain?.status === "active" && domain.providerHostnameId)
		origins.push(`https://${domain.hostname}`);
	const launcher = URL.parse(context.env.OS_URL);
	if (
		organization &&
		/^[a-z0-9][a-z0-9-]*$/.test(organization.slug) &&
		launcher?.protocol === "https:" &&
		!launcher.username &&
		!launcher.password
	) {
		launcher.hostname = `${organization.slug}.${launcher.hostname}`;
		origins.push(launcher.origin);
	}
	return origins;
}
