import { AGENT_BROWSER_CHAT_TOOLS } from "@tedix/api-contract/schemas/agent-browser-chat";
import { SAVED_GATEWAY_VERIFICATION_TOOL } from "@tedix/api-contract/schemas/dispatcher-health";
import { sanitizeToolName } from "@cloudflare/codemode";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
	humanReservedActionClasses,
	isPlatformCriticalActionType,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { AgentLifecycleEndpointSchema } from "@tedix/api-contract/schemas/mcp-governance";
import { ToolActionTypeSchema } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { preDispatchUnavailableToolResult } from "@tedix/mcp-shared/tool-result";
import { platformRouterRoot } from "@tedix/api-contract/utils/platform-namespaces";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { WORKFLOW_SYNTH_SESSION_PREFIX } from "@tedix/api-contract/utils/runtime-identity";
import {
	type ApprovalContext,
	type ApprovalTool,
	type DestructiveApprovalOptions,
	approvalFailure,
	reportApprovalEvidence,
	emitGovernanceAuditEvent,
	callerIsUserPrincipalPath,
} from "./governance";
import { thirdPartyTransport, resolveActionTypeOptIn } from "./approval-policy";
import {
	callerIsAgent,
	retryOnceOnTransientFailure,
} from "./approval-caller-checks";
import { automaticApprovalChecks } from "./approval-automatic";
import { classifyApproval } from "./approval-classify";

export async function checkPlatformAuthorization(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
	classification: ReturnType<typeof classifyApproval>,
	automaticApproval: ReturnType<
		typeof automaticApprovalChecks
	>["automaticApproval"],
): Promise<CallToolResult | null | undefined> {
	const {
		annotations,
		policy,
		isOwnedChannelBoundary,
		attemptProviderCredential,
		certificationStart,
		risk,
		configuredApproval,
		workflowCaller,
		humanBoundary,
		manifestProtectedEffect,
	} = classification;
	const declaredActionType = ToolActionTypeSchema.safeParse(tool.actionType);
	const tenantPolicy = options?.tenantPolicyCandidate;
	const nativePolicy = options?.nativePolicyCandidate;
	if (
		nativePolicy?.effect.disposition === "allow" &&
		nativePolicy.effect.riskTier === "bounded_write" &&
		nativePolicy.effect.blastRadius === "single_resource" &&
		!humanBoundary &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		!manifestProtectedEffect &&
		humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
			.length === 0 &&
		!(
			declaredActionType.success &&
			isPlatformCriticalActionType(declaredActionType.data)
		)
	) {
		if (!(await nativePolicy.revalidate().catch(() => false)))
			return approvalFailure("The native tool policy changed.");
		return automaticApproval(
			`native policy ${nativePolicy.revisionId}`,
			"native_policy",
		);
	}
	if (
		tenantPolicy?.effect.disposition === "allow" &&
		tenantPolicy.effect.riskTier === "bounded_write" &&
		tenantPolicy.effect.blastRadius === "single_resource" &&
		policy?.riskTier !== "high_impact_write" &&
		policy?.riskTier !== "external_side_effect" &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		!manifestProtectedEffect &&
		humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
			.length === 0 &&
		!(
			declaredActionType.success &&
			isPlatformCriticalActionType(declaredActionType.data)
		)
	) {
		return automaticApproval(
			`tenant policy ${tenantPolicy.revisionId}`,
			"tenant_policy",
		);
	}
	// A declared action type an organization admin opted in. An undeclared,
	// destructive or platform-critical tool, an explicit tool policy and the
	// owned publish boundary never take this path; external effects such as a
	// comment on a provider's issue may, because that is what the admin chose.
	if (
		declaredActionType.success &&
		risk !== "read" &&
		annotations?.readOnlyHint !== true &&
		!isPlatformCriticalActionType(declaredActionType.data) &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		!manifestProtectedEffect &&
		annotations?.destructiveHint !== true &&
		tool.writeCapability !== "destructive" &&
		risk !== "high_impact_write" &&
		humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
			.length === 0
	) {
		const latched = await automaticApproval();
		if (latched) return latched;
		const optIn = await resolveActionTypeOptIn(
			agent,
			tool,
			declaredActionType.data,
		);
		if (optIn)
			return automaticApproval(
				`Allowed without asking by the organization setting for "${declaredActionType.data.replaceAll("_", " ")}"`,
				`action_type:${declaredActionType.data}`,
				{
					resolvedBy: "action_type_opt_in",
					actionType: declaredActionType.data,
					grantId: optIn.grantId,
				},
			);
	}
	// A tenant skill reaches platform tools (os.*, tedix.*) on the public tedix
	// app, which another organization owns. The run, skill, tedi and policy
	// belong to the caller's organization, so authorize there; the API checks
	// that the run and declared namespace exist in that organization.
	const manifestOrganizationId =
		workflowCaller?.organizationId &&
		(workflowCaller.organizationId === agent.app?.organizationId ||
			agent.app?.visibility === "public")
			? workflowCaller.organizationId
			: undefined;
	if (
		!humanBoundary &&
		!manifestProtectedEffect &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		workflowCaller?.authType === "service" &&
		!workflowCaller.kernel &&
		workflowCaller.skillRunId &&
		workflowCaller.skillId &&
		workflowCaller.tediId &&
		manifestOrganizationId &&
		workflowCaller.workflowExecutionEpoch !== undefined &&
		agent.app?.organizationId &&
		agent.apiClient?.mcpGovernance?.resolveSkillManifestAuthorization
	) {
		let stage = "transport_policy";
		try {
			const resolveTransport =
				agent.apiClient.mcpGovernance.resolveAgentTransportPolicy;
			const transportPolicy = resolveTransport
				? await retryOnceOnTransientFailure(() =>
						resolveTransport({
							organizationId: manifestOrganizationId,
							tediId: workflowCaller.tediId,
						}),
					)
				: undefined;
			const askForClasses = transportPolicy?.autonomy?.askForClasses;
			if (
				askForClasses?.includes("*") ||
				askForClasses?.includes(`tool:${agent.appSlug ?? ""}:${tool.toolId}`) ||
				(transportPolicy?.requireExplicitApprovalPolicy &&
					thirdPartyTransport(tool))
			)
				return approvalFailure(
					`Action "${tool.toolId}" requires approval under its configured policy. No side effect was executed.`,
				);
			stage = "manifest_authorization";
			const gatewayNamespace =
				typeof tool.config?._aggregateNamespace === "string"
					? tool.config._aggregateNamespace
					: tool.toolId.split("__").slice(0, -1).join("__") || agent.appSlug;
			const gatewayMethod = tool.toolId.split("__").at(-1)!;
			// A skill declares and calls the Code Mode name. Platform RPC tools
			// sit under their endpoint's namespace (`rationaleRecords/create` is
			// `rationale.create_rationale_records`, gateway `tedix__…`); a nested
			// wrapper mounts under its slug (`notion-tedix__notion-fetch` is
			// `notion_tedix.notion_fetch`). Either pair names this tool.
			const codeModeNamespace = resolveMcpToolNamespace(
				tool,
				agent.appMetadata?.mcpConfig?.codeModeNamespaces as
					| Record<string, string>
					| undefined,
			);
			const codeModeMethod = sanitizeToolName(
				tool.toolId.includes("__")
					? tool.toolId.split("__").slice(1).join("__")
					: tool.toolId,
			);
			const governance = agent.apiClient.mcpGovernance;
			if (
				workflowCaller.workflowReasonTurn &&
				(tool.config?.transport !== "mcp" ||
					tool.config.mcpToolName !== "run_tedi_turn" ||
					typeof options?.args?.session_key !== "string" ||
					!options.args.session_key.startsWith(
						`${WORKFLOW_SYNTH_SESSION_PREFIX}${workflowCaller.skillRunId}:`,
					))
			)
				return approvalFailure(
					"Tool-free reasoning requires a synthesis turn for this run.",
				);
			const manifestInput = {
				organizationId: manifestOrganizationId,
				runId: workflowCaller.skillRunId,
				skillId: workflowCaller.skillId,
				tediId: workflowCaller.tediId,
				executionEpoch: workflowCaller.workflowExecutionEpoch,
				...(workflowCaller.workflowReasonTurn
					? { reasonTurn: true as const }
					: {}),
			};
			const resolveManifest = (namespace: string | undefined, method: string) =>
				retryOnceOnTransientFailure(() =>
					governance.resolveSkillManifestAuthorization!({
						...manifestInput,
						method,
						namespace,
						sourceAppSlug:
							typeof tool.config?._sourceAppSlug === "string"
								? tool.config._sourceAppSlug
								: agent.appSlug,
						targetTediId:
							typeof tool.config?._aggregateTediId === "string"
								? tool.config._aggregateTediId
								: undefined,
					}),
				);
			let resolution = await resolveManifest(gatewayNamespace, gatewayMethod);
			if (
				!resolution.approved &&
				(codeModeNamespace !== gatewayNamespace ||
					codeModeMethod !== gatewayMethod)
			)
				resolution = await resolveManifest(codeModeNamespace, codeModeMethod);
			// Skills stored before platform namespaces merged declare the router root.
			const legacyNamespace = platformRouterRoot(tool);
			if (
				!resolution.approved &&
				legacyNamespace !== undefined &&
				legacyNamespace !== codeModeNamespace &&
				legacyNamespace !== gatewayNamespace
			)
				resolution = await resolveManifest(legacyNamespace, codeModeMethod);
			if (resolution.approved && resolution.skillId && resolution.revision) {
				stage = "manifest_audit";
				emitGovernanceAuditEvent(
					agent,
					tool,
					"destructive_approved",
					`approved by manifest of skill ${resolution.skillId} rev ${resolution.revision}`,
					{
						resolvedBy: "skill_manifest",
						skillId: resolution.skillId,
						skillRevision: resolution.revision,
						skillRunId: workflowCaller.skillRunId,
					},
				);
				reportApprovalEvidence(options, {
					kind: "skill_manifest",
					approverId: `skill:${resolution.skillId}@${resolution.revision}`,
					approvedAt: new Date().toISOString(),
					singleUse: false,
					policy: {
						ruleId: `skill:${resolution.skillId}@${resolution.revision}`,
					},
				});
				return null;
			}
			return approvalFailure(
				resolution.denialReason === "skill_draft"
					? "Skill is draft; a signed-in organization owner or admin must certify and activate it before unattended runs, including read-only workflows. Draft tool calls require a user-started certification run on the current revision; no tool call was executed."
					: "Skill run identity or declared manifest capability is invalid; no side effect was executed.",
			);
		} catch (error) {
			// Upstream errors can include arguments or credentials; log correlation
			// and the failure class, never the message, cause or stack.
			console.warn("[governance] skill_manifest_authorization_unavailable", {
				stage,
				errorClass:
					error instanceof Error ? error.constructor.name : typeof error,
				organizationId: manifestOrganizationId,
				skillRunId: workflowCaller.skillRunId,
				skillId: workflowCaller.skillId,
				executionEpoch: workflowCaller.workflowExecutionEpoch,
				toolId: tool.toolId,
			});
			return approvalFailure(
				"Skill manifest authorization is unavailable; no side effect was executed.",
			);
		}
	}
	// An owner starting an active skill of this organization is the human
	// decision. The API checks membership, lifecycle and the workflow; every
	// effect inside the run keeps its own manifest and approval gates.
	if (
		!configuredApproval &&
		!isOwnedChannelBoundary &&
		!certificationStart &&
		callerIsUserPrincipalPath(agent) &&
		agent.callerIdentity?.userId &&
		!agent.callerIdentity.kernel &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "skills/runWorkflow" &&
		humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
			.length === 0 &&
		agent.app?.organizationId &&
		agent.apiClient?.mcpGovernance?.resolveOwnerSkillStart
	) {
		const skillId =
			typeof options?.args?.skillId === "string"
				? options.args.skillId
				: undefined;
		const slug =
			typeof options?.args?.slug === "string" ? options.args.slug : undefined;
		if (skillId || slug) {
			try {
				const start =
					await agent.apiClient.mcpGovernance.resolveOwnerSkillStart({
						organizationId: agent.app.organizationId,
						userId: agent.callerIdentity.userId,
						...(skillId ? { skillId } : {}),
						...(slug ? { slug } : {}),
					});
				if (start.approved) {
					emitGovernanceAuditEvent(
						agent,
						tool,
						"destructive_approved",
						"owner_skill_start",
						{
							resolvedBy: "owner_skill_start",
							skillId: start.skillId,
							skillRevision: start.revision,
						},
					);
					reportApprovalEvidence(options, {
						kind: "owner_skill_start",
						approverId: agent.callerIdentity.userId,
						approvedAt: new Date().toISOString(),
						singleUse: false,
					});
					return null;
				}
			} catch (error) {
				console.warn("[governance] owner_skill_start_unavailable", {
					errorClass:
						error instanceof Error ? error.constructor.name : typeof error,
					organizationId: agent.app.organizationId,
					toolId: tool.toolId,
				});
			}
		}
	}
	// Stopping one's own reply withdraws the user's request. Verify ownership
	// from the API receipt, never caller arguments or request metadata.
	if (
		!configuredApproval &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "kernelRuntime/cancelRun" &&
		tool.toolId.split("__").at(-1) === "cancel_home_run" &&
		callerIsUserPrincipalPath(agent) &&
		agent.callerIdentity?.userId &&
		!agent.callerIdentity.tediId &&
		!agent.callerIdentity.externalAgentPrincipalId &&
		!agent.callerIdentity.kernel &&
		!agent.callerIdentity.ownerHostSessionId &&
		agent.app?.organizationId &&
		(!options?.args?.organizationId ||
			options.args.organizationId === agent.app.organizationId) &&
		typeof options?.args?.runId === "string"
	) {
		try {
			const receipt = await agent.apiClient?.kernelRuntime.readRun({
				organizationId: agent.app.organizationId,
				runId: options.args.runId,
			});
			const saved = receipt?.run.metadata?.redriveInput;
			if (
				receipt?.run.id === options.args.runId &&
				receipt.run.organizationId === agent.app.organizationId &&
				isRecord(saved) &&
				saved.descopeUserId === agent.callerIdentity.userId
			) {
				emitGovernanceAuditEvent(
					agent,
					tool,
					"destructive_approved",
					"own_home_run",
				);
				reportApprovalEvidence(options, {
					kind: "own_home_run",
					approverId: agent.callerIdentity.userId,
					approvedAt: new Date().toISOString(),
					singleUse: false,
				});
				return null;
			}
		} catch {
			// Unavailable or inaccessible ownership proof retains the approval gate.
		}
	}
	// This call IS the human's approval. The API still checks the run, tenant,
	// conversation access and owner/admin authority; asking again creates a loop.
	// These two control routes have a conservative built-in high-impact class.
	// That class must not turn recording intent or answering into a second ask.
	// Wire annotations mark that class destructive too, so a Home tool counts
	// as destructive only when its own definition says so.
	// Only ids Tedix generates start with "home:". Loading every Home tool to
	// rule out the others would slow the first call on a new gateway instance.
	const homeSurfaceTool =
		tool.id?.startsWith("home:") === true &&
		(await import("./home-surface-tools")).isGeneratedHomeTool(tool);
	const controlBoundary =
		(homeSurfaceTool
			? tool.annotations?.destructiveHint === true
			: annotations?.destructiveHint === true) ||
		(risk === "high_impact_write" && !homeSurfaceTool) ||
		risk === "external_side_effect" ||
		humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`).length >
			0;
	if (
		!controlBoundary &&
		!configuredApproval &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "kernelRuntime/respondApproval" &&
		tool.toolId.split("__").at(-1) === "respond_home_approval" &&
		callerIsUserPrincipalPath(agent) &&
		agent.callerIdentity?.userId &&
		!agent.callerIdentity.tediId &&
		!agent.callerIdentity.externalAgentPrincipalId &&
		!agent.callerIdentity.kernel &&
		!agent.callerIdentity.ownerHostSessionId
	)
		return null;
	// Enqueue records intent; the kernel authorizes and risk-checks execution.
	// Tasks capability alone must not turn that ingress into a destructive action.
	if (
		!controlBoundary &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "kernelRuntime/enqueueMessage"
	)
		return null;
	// The API checks the owner's saved fixture or test workspace grant on
	// every call. Chat cleanup is confined to this session's disposable chat.
	if (
		!configuredApproval &&
		homeSurfaceTool &&
		tool.config?.transport === "rpc" &&
		workflowCaller?.authType === "external_agent" &&
		workflowCaller.externalAgentSessionId &&
		workflowCaller.organizationId === agent.app?.organizationId &&
		[
			AGENT_BROWSER_CHAT_TOOLS.send,
			AGENT_BROWSER_CHAT_TOOLS.delete,
			SAVED_GATEWAY_VERIFICATION_TOOL,
		].some(
			({ name, endpoint }) =>
				tool.toolId === `home__${name}` && tool.config?.endpoint === endpoint,
		)
	)
		return null;
	if (
		!humanBoundary &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		(!callerIsAgent(agent, options?.extra) ||
			risk === "read" ||
			(!risk && annotations?.readOnlyHint === true))
	)
		return null;
	const lifecycleEndpoint = AgentLifecycleEndpointSchema.safeParse(
		tool.config?.endpoint,
	);
	// Check admission before org autonomy so an admitted session can keep its lease
	// and record its result even when the organization has no standing consent.
	if (
		!humanBoundary &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		risk === "bounded_write" &&
		lifecycleEndpoint.success &&
		tool.config?.transport === "rpc" &&
		agent.callerIdentity?.authType === "external_agent" &&
		agent.callerIdentity.externalAgentPrincipalId &&
		agent.callerIdentity.externalAgentSessionId &&
		agent.app?.organizationId &&
		options?.args &&
		agent.apiClient?.mcpGovernance?.resolveAgentLifecycleAuthorization
	) {
		const principalId = agent.callerIdentity.externalAgentPrincipalId;
		const approveLifecycleWrite = (resolvedBy: string) => {
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_approved",
				"admitted_lifecycle_write",
				{ resolvedBy },
			);
			reportApprovalEvidence(options, {
				kind: "attempt_lifecycle",
				approverId: principalId,
				approvedAt: new Date().toISOString(),
				singleUse: false,
			});
			return null;
		};
		// Step reports and heartbeats are refused by their API handlers unless
		// this active session holds the named live Attempt, so the gateway does
		// not wait on a second lookup of the same fence (up to 7 s, 17 Dec 2026).
		if (
			(lifecycleEndpoint.data === "workItems/appendAttemptSteps" ||
				lifecycleEndpoint.data === "workItems/heartbeatAttempt") &&
			agent.callerIdentity.organizationId === agent.app.organizationId &&
			typeof options.args.id === "string" &&
			typeof options.args.attemptId === "string"
		)
			return approveLifecycleWrite("attempt_fence");
		try {
			const resolution =
				await agent.apiClient.mcpGovernance.resolveAgentLifecycleAuthorization({
					organizationId: agent.app.organizationId,
					principalId,
					sessionId: agent.callerIdentity.externalAgentSessionId,
					endpoint: lifecycleEndpoint.data,
					args: options.args,
				});
			if (resolution.approved) return approveLifecycleWrite("attempt");
		} catch {
			return preDispatchUnavailableToolResult(
				"attempt_authorization_unavailable",
				"Attempt authorization is unavailable; no side effect was executed.",
				5,
			);
		}
	}
	if (attemptProviderCredential)
		return approvalFailure(
			"Only the session holding this live Attempt can get its provider credential. No side effect was executed.",
		);
	return undefined;
}
