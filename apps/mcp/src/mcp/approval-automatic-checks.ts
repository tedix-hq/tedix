import { ToolActionTypeSchema } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	humanReservedActionClasses,
	isPlatformCriticalActionType,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import {
	evaluateOrganizationApprovalPolicy,
	organizationApprovalRisk,
} from "@tedix/api-contract/utils/organization-approval-policy";
import {
	isTedixOwnedChannelPublishBoundary,
	readApprovalPolicy,
} from "./approval-policy";
import type {
	ApprovalContext,
	ApprovalTool,
	DestructiveApprovalOptions,
} from "./governance";
import { resolveToolRiskPolicy } from "./tool-risk-policy";

export function organizationAllowsAutomaticApproval(
	organizationId: string,
	policy: Parameters<typeof evaluateOrganizationApprovalPolicy>[0]["policy"],
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
): boolean {
	return evaluateOrganizationApprovalPolicy({
		policy,
		organizationId,
		subject: "runtime",
		actionKind: "mcp.tool_call",
		riskLevel: organizationApprovalRisk(
			options?.nativePolicyCandidate?.effect.riskTier ??
				options?.tenantPolicyCandidate?.effect.riskTier ??
				resolveToolRiskPolicy({ meta: tool.meta ?? null })?.riskTier,
		),
		toolSlug: `${agent.appSlug}.${tool.toolId}`,
	}).automaticApprovalAllowed;
}

export function requiresSeparatePlatformApproval(
	agent: ApprovalContext,
	tool: ApprovalTool,
	source: "native" | "tenant",
	acceptedApprovalPolicy?: "always",
): boolean {
	const declared = ToolActionTypeSchema.safeParse(tool.actionType);
	const approvalPolicy = readApprovalPolicy(agent, tool);
	return (
		isTedixOwnedChannelPublishBoundary(agent, tool) ||
		(approvalPolicy !== null && approvalPolicy !== acceptedApprovalPolicy) ||
		humanReservedActionClasses(
			`${agent.appSlug ?? ""}:${tool.toolId} ${tool.config?.endpoint ?? ""}${
				source === "tenant" ? ` ${tool.config?.mcpToolName ?? ""}` : ""
			}`,
		).length > 0 ||
		(declared.success && isPlatformCriticalActionType(declared.data))
	);
}

export function isSingleResourceBoundedWrite(effect: {
	riskTier: string;
	blastRadius: string;
}): boolean {
	return (
		effect.riskTier === "bounded_write" &&
		effect.blastRadius === "single_resource"
	);
}

// Work history covers these runner and Work updates; they still produce
// gateway audit events and policy evidence, so they do not need queue rows.
export function skipPolicyApprovalQueueRow(
	tool: ApprovalTool,
	queueRow?: { inWorkHistory?: boolean },
): boolean {
	return (
		queueRow?.inWorkHistory === true ||
		(tool.config?.transport === "rpc" &&
			typeof tool.config.endpoint === "string" &&
			[
				"workAgentSessions/report",
				"dispatcherHealth/report",
				"workItems/updateSpecification",
				"agentTurnTriage/recordSessionFeedback",
				"workAgentSessions/recordEvents",
				"machines/claimSharedBrowserCalls",
				"machines/claimToolCalls",
			].includes(tool.config.endpoint))
	);
}
