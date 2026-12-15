import { getOrganizationAggregatorGateways } from "@tedix/db/queries/organization-members";
import { coreDb } from "@tedix/db/core-store/scope";
import type { WorkspaceEnv } from "./env";

/**
 * Views load through the organization's own gateway app: the MCP host
 * refuses a person's session for an app of another organization. The gateway
 * slug is looked up once per organization and kept for this object.
 */
export function createViewAppSlug(env: WorkspaceEnv) {
	let viewApp: { organizationId: string; slug: string } | null = null;
	return async function viewAppSlug(organizationId: string): Promise<string> {
		if (viewApp?.organizationId === organizationId) return viewApp.slug;
		const gateway = (
			await getOrganizationAggregatorGateways(coreDb(env), [organizationId])
		).get(organizationId);
		if (!gateway)
			throw new Error(
				"This organization has no app gateway to show views; answer in text instead",
			);
		viewApp = { organizationId, slug: gateway.slug };
		return gateway.slug;
	};
}
