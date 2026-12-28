import { call } from "@orpc/server";
import { OrganizationRequestSchema } from "@tedix/api-contract/schemas/workspace-organization";
import type { BaseContext } from "../orpc";
import { privateWorkspaceContext } from "./private-workspace-context";
import { organizationPurposeContractRouter as purpose } from "./organization-purpose";
import { searchAuditEvents } from "./audit";
import {
	governanceContractRouter,
	redactDecisionRightsForAgents,
} from "./governance";
import { rulesContractRouter } from "./rules";
import { osApprovalRulesContractRouter } from "./os-approval-rules";

export async function readWorkspaceOrganization(
	env: CloudflareEnv,
	input: unknown,
	waitUntil: NonNullable<BaseContext["waitUntil"]>,
) {
	const request = OrganizationRequestSchema.parse(input);
	const { context } = await privateWorkspaceContext(env, request, waitUntil);
	const { read } = request;
	switch (read.action) {
		case "getPurpose":
			return call(
				purpose.getActive,
				{},
				{ context, path: ["organizationPurpose", "getActive"] },
			);
		case "listPurposeRevisions":
			return call(
				purpose.listRevisions,
				{ limit: read.limit },
				{ context, path: ["organizationPurpose", "listRevisions"] },
			);
		case "listRules":
			return call(rulesContractRouter.list, read.filters, {
				context,
				path: ["rules", "list"],
			});
		case "listApprovalRules":
			return call(osApprovalRulesContractRouter.list, undefined, {
				context,
				path: ["osApprovalRules", "list"],
			});
		case "getGovernance": {
			const result = await call(governanceContractRouter.overview, undefined, {
				context,
				path: ["governance", "overview"],
			});
			return {
				decisionRights: redactDecisionRightsForAgents(result.decisionRights),
				pendingApprovalsTotal: result.pendingApprovalsTotal,
				tediTotal: result.tediTotal,
			};
		}
		case "searchAudit": {
			const { data, pagination } = await call(searchAuditEvents, read.filters, {
				context,
				path: ["audit", "search"],
			});
			return {
				events: data.map(
					({
						id,
						actorId,
						actorType,
						action,
						resourceType,
						resourceId,
						timestamp,
					}) => ({
						id,
						actorId,
						actorType,
						action,
						resourceType,
						resourceId,
						timestamp,
					}),
				),
				nextCursor: pagination.nextCursor,
			};
		}
	}
}
