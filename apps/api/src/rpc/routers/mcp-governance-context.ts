import { extractJwtScopes } from "@tedix/auth/types";
import { createError, ErrorCodes } from "../orpc";
import { implement } from "@orpc/server";
import { mcpGovernanceContract } from "@tedix/api-contract/contracts/mcp-governance";
import type { BaseContext } from "../orpc";
import { resolveServiceBindingOrganizationId } from "../forwarded-mcp-user";
import { withAuth } from "../orpc-forwarded-identity";
import { withServiceAuth } from "../service-auth";

export const mcpGovernanceOs = implement(
	mcpGovernanceContract,
).$context<BaseContext>();
export const serviceOs = mcpGovernanceOs.use(withServiceAuth);
export const authOs = mcpGovernanceOs.use(withAuth);

/** withServiceAuth leaves the organization to the gateway's X-Tedix-Org-Id. */
export async function assertGatewayOrganization(
	context: BaseContext,
	organizationId: string,
): Promise<void> {
	const gatewayOrganizationId =
		context.organizationId ??
		(await resolveServiceBindingOrganizationId(context));
	if (gatewayOrganizationId !== organizationId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Approval organization does not match the gateway context",
		);
}

export function hasVerifiedUserScope(
	context: BaseContext,
	scope: string,
): boolean {
	const scopes =
		context.oidcScopes ?? (context.user ? extractJwtScopes(context.user) : []);
	return scopes.includes(scope);
}
