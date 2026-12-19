import {
	hasTenantToolPolicyFenceForSource,
	hasTenantToolPolicyFenceInOrganization,
} from "@tedix/db/queries/tenant-tool-policy/policies";
import { assertGatewayOrganization, serviceOs } from "./mcp-governance-context";

export const resolveTenantPolicyOrganizationPresence =
	serviceOs.resolveTenantPolicyOrganizationPresence.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			return {
				fenced: await hasTenantToolPolicyFenceInOrganization(
					context.db,
					input.organizationId,
				),
			};
		},
	);

export const resolveTenantPolicyPresence =
	serviceOs.resolveTenantPolicyPresence.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		return {
			fenced: await hasTenantToolPolicyFenceForSource(context.db, input),
		};
	});
