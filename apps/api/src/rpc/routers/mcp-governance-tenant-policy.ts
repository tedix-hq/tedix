import { TenantToolPolicySchema } from "@tedix/api-contract/schemas/tenant-tool-policy";
import {
	listTenantToolPolicies as listTenantToolPoliciesQuery,
	listDeletedTenantPolicyFences as listDeletedTenantPolicyFencesQuery,
} from "@tedix/db/queries/tenant-tool-policy";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { listMachinePolicyInventoryCandidates } from "@tedix/db/queries/external-agent-identity/mcp-credential-reads";
import { requireOrgId } from "../org-scope";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { authOs } from "./mcp-governance-context";

export const listDeletedTenantPolicyFences =
	authOs.listDeletedTenantPolicyFences
		.use(AUTHZ.settingsRead)
		.handler(async ({ context }) => ({
			items: await listDeletedTenantPolicyFencesQuery(
				context.db,
				requireOrgId(context),
			),
		}));

export const listTenantToolPolicies = authOs.listTenantToolPolicies
	.use(AUTHZ.settingsRead)
	.handler(async ({ context }) => {
		const rows = await listTenantToolPoliciesQuery(
			context.db,
			requireOrgId(context),
		);
		return { items: rows.map((row) => TenantToolPolicySchema.parse(row)) };
	});

export const listMachinePolicyInventory = authOs.listMachinePolicyInventory
	.use(AUTHZ.settingsWrite)
	.handler(async ({ context }) => {
		const organizationId = requireOrgId(context);
		if (
			context.authType !== "user" ||
			!context.userId ||
			context.user?.sub !== context.userId ||
			!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an active owner or admin can review machine sessions",
			);
		const now = new Date().toISOString();
		const candidates = await listMachinePolicyInventoryCandidates(context.db, {
			organizationId,
			now,
		});
		const checked = await Promise.all(
			candidates.map(async (candidate) =>
				resolveAuthorizedExternalAgentMcpSession(context.db, {
					organizationId,
					...candidate,
					now,
				}),
			),
		);
		return {
			items: checked.flatMap((entry) =>
				entry
					? [
							{
								principalId: entry.principal.id,
								principalName:
									entry.principal.displayName || entry.principal.id,
								sessionId: entry.session.id,
								clientRecordId: entry.credential.clientRecordId,
								mcpServerId: entry.credential.mcpServerId,
							},
						]
					: [],
			),
		};
	});
