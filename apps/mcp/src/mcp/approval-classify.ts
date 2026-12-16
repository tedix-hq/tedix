import { isExternalAgentEnrollment } from "@tedix/api-contract/utils/owner-tool-execution";
import { declaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
import {
	builtinToolPolicyMetadata,
	humanReservedActionClasses,
	isWorkItemPurposeRepairCall,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { type ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { connectedProviderId } from "@tedix/mcp-shared/auth/tool-scopes";
import { resolveToolRiskPolicy } from "./tool-risk-policy";
import { reviewedConnectedCallEffect } from "./connected-call-effect";
import {
	type ApprovalContext,
	type ApprovalTool,
	type DestructiveApprovalOptions,
	callerIsUserPrincipalPath,
} from "./governance";
import {
	isTedixOwnedChannelPublishBoundary,
	readApprovalPolicy,
} from "./approval-policy";
import { callerIsAgent } from "./approval-caller-checks";

export function classifyApproval(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
	annotations: ToolAnnotations | null | undefined,
) {
	const isOwnedChannelBoundary = isTedixOwnedChannelPublishBoundary(
		agent,
		tool,
	);
	const policy = resolveToolRiskPolicy({ meta: tool.meta ?? null });
	// Persisted operator tools can predate policy metadata. Bind this built-in
	// classification to the RPC route and verified identity, never request metadata.
	const toolName = tool.toolId.split("__").at(-1);
	const sessionLifecycleTool =
		tool.config?.transport === "rpc" &&
		((toolName === "end_external_agent_session" &&
			tool.config.endpoint === "externalAgentIdentity/endSession") ||
			(toolName === "revoke_external_agent_mcp_credential" &&
				tool.config.endpoint === "externalAgentIdentity/revokeMcpCredential"))
			? toolName
			: undefined;
	// The API accepts these only from the gateway-verified session and client,
	// so an owner-approved replay of an own-session call can never succeed.
	// A credential revoke must also name the bearer this call arrived with.
	const ownSessionLifecycle =
		!!sessionLifecycleTool &&
		builtinToolPolicyMetadata(sessionLifecycleTool)?.ownSessionRisk === "low" &&
		agent.callerIdentity?.authType === "external_agent" &&
		!!agent.callerIdentity.externalAgentPrincipalId &&
		!!agent.callerIdentity.externalAgentSessionId &&
		!!agent.callerIdentity.externalAgentClientRecordId &&
		!!agent.app?.organizationId &&
		agent.callerIdentity.organizationId === agent.app.organizationId &&
		options?.args?.organizationId === agent.app.organizationId &&
		options.args.principalId ===
			agent.callerIdentity.externalAgentPrincipalId &&
		options.args.sessionId === agent.callerIdentity.externalAgentSessionId &&
		(sessionLifecycleTool !== "revoke_external_agent_mcp_credential" ||
			options.args.clientRecordId ===
				agent.callerIdentity.externalAgentClientRecordId);
	// A runner's own Attempt credential: the API issues it only to the session
	// holding the live Attempt whose recorded route names that key or gateway,
	// and the Attempt check below must match this session. An owner-approved
	// replay runs as the owner, whom the API refuses, so a card could never run.
	const attemptProviderCredential =
		tool.config?.transport === "rpc" &&
		toolName === "issue_work_attempt_provider_credential" &&
		tool.config.endpoint === "workItems/issueAttemptProviderCredential" &&
		agent.callerIdentity?.authType === "external_agent" &&
		!!agent.callerIdentity.externalAgentPrincipalId &&
		!!agent.callerIdentity.externalAgentSessionId &&
		!agent.callerIdentity.ownerHostSessionId &&
		!agent.callerIdentity.kernel &&
		!!agent.app?.organizationId &&
		agent.callerIdentity.organizationId === agent.app.organizationId;
	// An owner/admin purpose repair is bounded; any other update stays unclassified.
	const purposeRepairPolicy =
		policy?.argumentPolicy === "work_item_purpose_repair";
	const boundedPurposeRepair =
		purposeRepairPolicy &&
		policy.riskTier === "bounded_write" &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "workItems/updateSpecification" &&
		isWorkItemPurposeRepairCall(options?.args);
	const reviewedEffect =
		tool.config?.transport === "mcp"
			? reviewedConnectedCallEffect({
					providerId: connectedProviderId(tool),
					toolName:
						typeof tool.config.mcpToolName === "string"
							? tool.config.mcpToolName
							: undefined,
					args: options?.args,
				})
			: undefined;
	// The API checks active owner/admin membership, draft state and revision.
	const certificationStart =
		callerIsUserPrincipalPath(agent) &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "skills/runWorkflow" &&
		options?.args?.certification === true;
	const risk =
		reviewedEffect ??
		(certificationStart ? "bounded_write" : undefined) ??
		(ownSessionLifecycle
			? "bounded_write"
			: sessionLifecycleTool || (policy?.argumentPolicy && !purposeRepairPolicy)
				? "high_impact_write"
				: purposeRepairPolicy
					? boundedPurposeRepair
						? "bounded_write"
						: undefined
					: policy?.riskTier);
	if (ownSessionLifecycle || reviewedEffect || certificationStart)
		annotations = {
			...annotations,
			readOnlyHint: reviewedEffect === "read",
			destructiveHint: false,
		};
	const configuredApproval = readApprovalPolicy(agent, tool);
	const workflowCaller = agent.callerIdentity;
	// A Tedix API tool whose stored row declares it a read ("list secrets",
	// "get provider key spend") names a reserved subject without acting on it.
	// The declaration is an owner's D1 statement, never derived from the name.
	const declaredClass = declaredToolClass(tool);
	const declaredRead =
		tool.config?.transport === "rpc" &&
		declaredClass?.writeCapability === "read" &&
		declaredClass.riskTier === "read" &&
		risk === "read" &&
		annotations?.readOnlyHint === true;
	// So only a person may declare a tool a read; standing autonomy covers
	// ordinary tool edits, not this statement.
	const agentDeclaresRead =
		callerIsAgent(agent, options?.extra) &&
		tool.config?.transport === "rpc" &&
		(tool.config.endpoint === "appTools/create" ||
			tool.config.endpoint === "appTools/update") &&
		options?.args?.writeCapability === "read";
	const humanBoundary =
		isExternalAgentEnrollment(tool.config) ||
		agentDeclaresRead ||
		annotations?.destructiveHint === true ||
		(!reviewedEffect &&
			!certificationStart &&
			// Giving up the caller's own bearer reduces access; it is not the
			// credential handling the reserved class protects.
			!ownSessionLifecycle &&
			!attemptProviderCredential &&
			!declaredRead &&
			humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
				.length > 0) ||
		risk === "high_impact_write" ||
		risk === "external_side_effect";
	// Only a verified run and its pinned, active revision can approve a declared
	// capability. Service headers alone are correlation, not authorization.
	const manifestProtectedEffect =
		humanReservedActionClasses(
			`${tool.config?.endpoint ?? ""} ${tool.config?.mcpToolName ?? ""}`,
		).length > 0;
	return {
		annotations,
		policy,
		isOwnedChannelBoundary,
		ownSessionLifecycle,
		attemptProviderCredential,
		reviewedEffect,
		certificationStart,
		risk,
		configuredApproval,
		workflowCaller,
		humanBoundary,
		manifestProtectedEffect,
	};
}
