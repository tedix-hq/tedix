import { sha256Hex } from "@tedix/worker-kit/crypto";
import { WorkspaceStandingDispatchSchema } from "@tedix/api-contract/schemas/workspace-connection-read";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { requiresSeparatePlatformApproval } from "./approval-automatic-checks";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
	decideAutonomousAction,
	humanReservedActionClasses,
	type DelegationAutonomyPolicy,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { decideAutoApproval } from "@tedix/api-contract/utils/approval-policy";
import { isInternalWorkAttemptMessage } from "@tedix/api-contract/utils/kernel-write-approval";
import { type ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	sensitiveDataLatchRefusal,
	SensitiveDataEgressApprovalSchema,
} from "@tedix/api-contract/schemas/sensitive-data-latch";
import { exactEgressFetchUrl } from "./exact-egress-fetch";
import {
	callerRunRef,
	type LatchLookup,
	lookupSensitiveDataLatch,
} from "./sensitive-data-latch";
import { preDispatchUnavailableToolResult } from "@tedix/mcp-shared/tool-result";
import { normalizeCallerIdentity } from "./caller-identity-resolution";
import {
	type ApprovalContext,
	type ApprovalTool,
	type DestructiveApprovalOptions,
	approvalFailure,
	reportApprovalEvidence,
	emitGovernanceAuditEvent,
	callerIsUserPrincipalPath,
} from "./governance";
import {
	readApprovalPolicy,
	readConfiguredApprovalPolicy,
	thirdPartyTransport,
	requiresExplicitThirdPartyApprovalPolicy,
	resolveWorkItemAuthorization,
} from "./approval-policy";
import {
	isOwnerApprovalReplayCall,
	ownerToolApproval,
} from "./owner-tool-approval";
import { callerIsAgent, checkApprovalCaller } from "./approval-caller-checks";
import {
	lookupGrantStage,
	replayHomeApprovalStage,
	replayOwnerApprovalStage,
} from "./approval-grant-replay";
import {
	automaticApprovalChecks,
	checkPolicyCandidates,
} from "./approval-automatic";
import { personalAgentOperationStage } from "./personal-agent-operations";
import { classifyApproval } from "./approval-classify";
import { checkSkillToolConsent } from "./approval-skill-consent";
import { INPUT_REQUIRED_META_KEY } from "./mrtr";
import { boundedStep, GatewayStepDeadlineError } from "./phase-timings";
import { REQUEST_WORK_PLATFORM_APPROVAL } from "@tedix/api-contract/schemas/work-platform-approval";
import { REQUEST_WORK_GMAIL_DRAFT } from "@tedix/api-contract/schemas/work-gmail-draft";
import { checkPlatformAuthorization } from "./approval-platform-authorization";
import {
	requestDestructiveConfirmation,
	checkStatelessConfirmation,
} from "./approval-confirmation";

export async function requireDestructiveToolApproval(
	agent: ApprovalContext,
	tool: ApprovalTool,
	annotations?: ToolAnnotations | null,
	options?: DestructiveApprovalOptions,
): Promise<CallToolResult | null> {
	let park: (() => Promise<CallToolResult | null | undefined>) | undefined;
	const refusal = await decideDestructiveToolApproval(
		agent,
		tool,
		annotations,
		options,
		(offered) => {
			park = offered;
		},
	);
	// Typed outcomes (a check that could not run, an open approval request)
	// keep their own recovery; only a plain refusal becomes a question.
	const typed = Object.keys(refusal?._meta ?? {}).some(
		(key) => key !== INPUT_REQUIRED_META_KEY,
	);
	if (!refusal || !park || typed) return refusal;
	try {
		const parked = await park();
		return parked === undefined ? refusal : parked;
	} catch {
		return refusal;
	}
}

async function decideDestructiveToolApproval(
	agent: ApprovalContext,
	tool: ApprovalTool,
	annotations: ToolAnnotations | null | undefined,
	options: DestructiveApprovalOptions | undefined,
	offerSkillCallApproval: (
		park: () => Promise<CallToolResult | null | undefined>,
	) => void,
): Promise<CallToolResult | null> {
	agent = checkApprovalCaller(agent, tool);
	const standing = options?.extra?._meta?.["tedix/workspaceStandingAccess"];
	if (tool.config?.workspaceStandingAction && standing === undefined)
		return approvalFailure(
			"Use this action from the workspace that approved it.",
		);
	// Sensitive-data latch. Read once per call, only when a run is involved.
	// An ordinary Home approval cannot override the latch: its approver may
	// not have known about the sensitive read. Only the bound fetch card can.
	const replayEgress = isOwnerApprovalReplayCall(agent, options)
		? SensitiveDataEgressApprovalSchema.safeParse(
				options?.extra?._meta?.["com.tedix/sensitiveDataEgress"],
			)
		: undefined;
	if (
		isOwnerApprovalReplayCall(agent, options) &&
		options?.extra?._meta?.["com.tedix/sensitiveDataEgress"] !== undefined &&
		!replayEgress?.success
	)
		return approvalFailure("Invalid sensitive-data fetch approval binding.");
	const latchRunRef =
		callerRunRef(agent.callerIdentity) ??
		(replayEgress?.success ? replayEgress.data.runRef : null);
	let latchLookup: Promise<LatchLookup> | undefined;
	const sensitiveLatch = (): Promise<LatchLookup> =>
		(latchLookup ??= latchRunRef
			? boundedStep(agent, "sensitive_latch", () =>
					lookupSensitiveDataLatch(agent, latchRunRef),
				).catch((): LatchLookup => ({ status: "unavailable" }))
			: Promise.resolve({ status: "clear" }));
	// One bounded read serves the platform default, the autonomy decision and the
	// organization policy check of this call. A read that ran out of time is not
	// repeated: the call is refused as unavailable instead of waiting again.
	const readTransportPolicy =
		agent.apiClient?.mcpGovernance?.resolveAgentTransportPolicy;
	let transportPolicyLookup:
		| {
				organizationId: string;
				policy: ReturnType<NonNullable<typeof readTransportPolicy>>;
		  }
		| undefined;
	const transportPolicy = (organizationId: string) => {
		if (transportPolicyLookup?.organizationId !== organizationId) {
			const policy = boundedStep(agent, "transport_policy", () =>
				readTransportPolicy!({
					organizationId,
					...(agent.callerIdentity?.tediId
						? { tediId: agent.callerIdentity.tediId }
						: {}),
				}),
			);
			policy.catch((error: unknown) => {
				if (
					!(error instanceof GatewayStepDeadlineError) &&
					transportPolicyLookup?.policy === policy
				)
					transportPolicyLookup = undefined;
			});
			transportPolicyLookup = { organizationId, policy };
		}
		return transportPolicyLookup.policy;
	};
	const { automaticApproval, organizationApproval } = automaticApprovalChecks(
		agent,
		tool,
		options,
		latchRunRef,
		sensitiveLatch,
		readTransportPolicy ? transportPolicy : undefined,
	);
	if (latchRunRef && tool.publicEgress === true) {
		const lookup = await sensitiveLatch();
		if (lookup.status === "unavailable")
			return preDispatchUnavailableToolResult(
				"sensitive_data_latch_unavailable",
				"The run's sensitive-data lock could not be checked; this action sends data outside the organization, so it was not executed.",
				5,
			);
		if (lookup.status === "latched") {
			const url = exactEgressFetchUrl(tool.config, options?.args ?? {});
			if (
				url &&
				annotations?.readOnlyHint === true &&
				annotations.destructiveHint !== true &&
				lookup.active === true &&
				lookup.exactFetchApprovalEnabled === true &&
				options?.tenantPolicyCandidate?.effect.disposition !== "deny" &&
				options?.nativePolicyCandidate?.effect.disposition !== "deny"
			) {
				const binding = {
					runRef: latchRunRef,
					latchedAt: lookup.latch.latchedAt,
					url,
					configHash: await sha256Hex(JSON.stringify(tool.config ?? {})),
				};
				if (
					replayEgress?.success &&
					JSON.stringify(replayEgress.data) !== JSON.stringify(binding)
				)
					return approvalFailure(
						"The approved fetch or sensitive-data lock changed.",
					);
				const approval = await ownerToolApproval(agent, tool, {
					...options,
					sensitiveDataEgress: binding,
				});
				if (approval !== undefined) return approval;
			}
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_denied",
				"sensitive_data_latch:public_egress",
				{ runRef: latchRunRef, latchedAt: lookup.latch.latchedAt },
			);
			return approvalFailure(
				sensitiveDataLatchRefusal(lookup.latch, `Action "${tool.toolId}"`),
			);
		}
	}
	if (replayEgress?.success)
		return approvalFailure(
			"The exact fetch approval is no longer valid for this run or tool.",
		);
	const homeApprovalId =
		options?.extra?._meta?.["com.tedix/homeApprovalRequestId"];
	const homeUserId =
		agent.callerIdentity?.userId ?? agent.callerIdentity?.approvedHomeUserId;
	const homeReplay = await replayHomeApprovalStage(
		agent,
		tool,
		options,
		homeApprovalId,
		homeUserId,
	);
	if (homeReplay !== undefined) return homeReplay;
	// The platform's replay of an owner tool approval: only the matched,
	// consumed receipt lets it run; no policy or default may stand in.
	const ownerReplay = await replayOwnerApprovalStage(agent, tool, options);
	if (ownerReplay !== undefined) return ownerReplay;
	const candidateDecision = await checkPolicyCandidates(
		agent,
		tool,
		options,
		annotations,
		automaticApproval,
	);
	if (candidateDecision) return candidateDecision;
	const classification = classifyApproval(agent, tool, options, annotations);
	if (standing !== undefined) {
		const identity = agent.callerIdentity;
		const parsed = WorkspaceStandingDispatchSchema.safeParse({
			...(isRecord(standing) ? standing : {}),
			organizationId: agent.app?.organizationId,
			toolName: tool.toolId,
			args: options?.args ?? {},
		});
		if (
			!parsed.success ||
			identity?.authType !== "service" ||
			!identity.kernel ||
			parsed.data.configHash !==
				(await sha256Hex(JSON.stringify(tool.config ?? {}))) ||
			classification.risk !== "bounded_write" ||
			classification.annotations?.readOnlyHint !== false ||
			classification.annotations.destructiveHint === true ||
			!tool.config?.workspaceStandingAction ||
			requiresSeparatePlatformApproval(agent, tool, "tenant")
		)
			return approvalFailure("This write needs its own approval.");
		const actor = parsed.data.actor;
		if (
			(actor.kind === "schedule" && (identity.userId || identity.tediId)) ||
			(actor.kind === "user" && actor.id !== identity.userId) ||
			(actor.kind === "tedi" &&
				(actor.tediId !== identity.tediId ||
					(identity.userId !== undefined && identity.userId !== actor.tediId)))
		)
			return approvalFailure("The workspace actor could not be verified.");
		try {
			const grant =
				await agent.apiClient?.mcpGovernance.resolveWorkspaceStandingAccess(
					parsed.data,
				);
			if (grant?.grantId)
				return automaticApproval(
					"Standing permission for this workspace connection",
					"workspace_connection_standing",
					{ workspaceConnectionGrantId: grant.grantId },
				);
		} catch {
			return approvalFailure(
				"The workspace connection permission could not be verified.",
			);
		}
		return approvalFailure(
			"This action is outside the workspace's standing permission.",
		);
	}
	// The organization listed this tool for personal agents, so the approved
	// operation decides; no other approval or default may stand in for it.
	const operation = await personalAgentOperationStage(agent, tool, options);
	if (operation !== undefined) return operation;
	if (candidateDecision !== undefined) return candidateDecision;
	// This route only parks a request and checks the runner's live Work in
	// the API. Requiring a card to create that card would deadlock the flow.
	if (
		tool.config?.transport === "rpc" &&
		((tool.config.endpoint === REQUEST_WORK_PLATFORM_APPROVAL &&
			agent.callerIdentity?.authType === "external_agent") ||
			(tool.config.endpoint === REQUEST_WORK_GMAIL_DRAFT &&
				agent.callerIdentity?.authType === "tedi"))
	)
		return null;
	const skillConsent = await checkSkillToolConsent(
		agent,
		tool,
		classification,
		options,
		organizationApproval,
		automaticApproval,
		offerSkillCallApproval,
	);
	if (skillConsent !== undefined) return skillConsent;
	// This RPC is author-only, even for owners. The API checks Work access and
	// includes the verified author in the delete itself, so a card cannot
	// authorize removing another author's comment.
	if (
		!classification.configuredApproval &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "workItems/deleteComment" &&
		tool.publicEgress !== true &&
		agent.callerIdentity?.authType !== "service" &&
		(agent.callerIdentity?.authType === "external_agent" ||
			agent.callerIdentity?.authType === "tedi" ||
			agent.callerIdentity?.ownerHostSessionId)
	)
		return null;
	const platformDecision = await checkPlatformAuthorization(
		agent,
		tool,
		options,
		classification,
		automaticApproval,
	);
	if (platformDecision !== undefined) return platformDecision;
	const {
		isOwnedChannelBoundary,
		ownSessionLifecycle,
		reviewedEffect,
		certificationStart,
		risk,
		configuredApproval,
		humanBoundary,
		manifestProtectedEffect,
	} = classification;
	annotations = classification.annotations;
	// Platform default (organization-autonomy.v1.json): Tedix's own
	// in-organization operations (Work items, workspace and app management,
	// skill and schedule operations, run starts) need no card unless the
	// organization opted out. The tool and its API route decide, never request
	// text. Critical actions, external effects, configured approval policies,
	// manifest-protected effects and the owned publish boundary keep their gates;
	// a skill run's own calls were decided by its manifest above, and a person
	// starting a skill by the owner check above, and an agent's own Work
	// lifecycle writes by the Attempt check above.
	// Only the organization's own people and tedis inherit the default. External
	// agents, owner-host coding sessions, service and anonymous callers keep
	// their gates unless the organization grants explicit autonomy; the
	// exceptions are a runner's own Clef tool choice and Attempt start below.
	const identity = agent.callerIdentity;
	const inOrganizationCaller =
		!!identity &&
		!identity.externalAgentPrincipalId &&
		!identity.ownerHostSessionId &&
		!identity.kernel &&
		((identity.authType === "tedi" && !!identity.tediId) ||
			(callerIsUserPrincipalPath(agent) && !!identity.userId));
	// The internal RPC authorizes the sender against this Work and its attempt.
	const workFollowup =
		tool.config?.transport === "rpc" &&
		isInternalWorkAttemptMessage(tool.toolId, tool.config.endpoint as string) &&
		risk === "bounded_write" &&
		annotations?.destructiveHint !== true &&
		options?.args?.interrupt !== true;
	const ownerHostFollowup =
		workFollowup &&
		callerIsUserPrincipalPath(agent) &&
		!!identity?.userId &&
		!!identity.ownerHostSessionId &&
		!identity.kernel &&
		!identity.externalAgentPrincipalId;
	const runnerSession =
		identity?.authType === "external_agent" &&
		!!identity.externalAgentPrincipalId &&
		!!identity.externalAgentSessionId &&
		!identity.ownerHostSessionId &&
		!identity.kernel;
	// The API checks the active runner, assigned harness and Work admission rules.
	const runnerAttemptStart =
		runnerSession &&
		!!agent.app?.organizationId &&
		identity.organizationId === agent.app.organizationId &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "workItems/startAttempt" &&
		risk === "bounded_write" &&
		annotations?.destructiveHint !== true;
	// A runner asks Clef which tool runs its Work before it can start an
	// Attempt. The API records only that routing decision in the caller's org.
	const runnerToolChoice =
		runnerSession &&
		!!agent.app?.organizationId &&
		identity.organizationId === agent.app.organizationId &&
		tool.config?.transport === "rpc" &&
		tool.config.endpoint === "agentTurnTriage/chooseTool" &&
		risk === "bounded_write" &&
		annotations?.destructiveHint !== true;
	const platformOperationCandidate =
		(inOrganizationCaller ||
			ownerHostFollowup ||
			runnerAttemptStart ||
			runnerToolChoice) &&
		!isOwnedChannelBoundary &&
		// A person's ordinary skill start is the owner check's decision above;
		// a certification run is not (the API checks owner/admin, draft and
		// revision), so it takes the default like any other run start.
		!(
			callerIsUserPrincipalPath(agent) &&
			tool.config?.endpoint === "skills/runWorkflow" &&
			!certificationStart
		) &&
		!configuredApproval &&
		tool.config?.transport === "rpc" &&
		risk !== "external_side_effect" &&
		(workFollowup ||
			(!manifestProtectedEffect &&
				humanReservedActionClasses(`${agent.appSlug ?? ""}:${tool.toolId}`)
					.length === 0));
	const platformEndpoint =
		typeof tool.config?.endpoint === "string" ? tool.config.endpoint : null;
	if (
		platformOperationCandidate &&
		agent.app?.organizationId &&
		readTransportPolicy
	) {
		try {
			const policy = await transportPolicy(agent.app.organizationId);
			const decision = decideAutoApproval({
				kind: "platform",
				toolName: tool.toolId,
				endpoint: platformEndpoint,
				policy,
				classId: `tool:${agent.appSlug ?? ""}:${tool.toolId}`,
			});
			if (decision.autoApprove)
				return automaticApproval(decision.reason, decision.ruleId!, undefined, {
					inWorkHistory: decision.ruleId === "work_items",
				});
		} catch {
			// Without the policy the normal gates below decide; nothing has run.
		}
	}
	let autonomy: DelegationAutonomyPolicy | undefined;
	if (
		callerIsAgent(agent, options?.extra) &&
		readTransportPolicy &&
		agent.app?.organizationId
	) {
		try {
			const policy = await transportPolicy(agent.app.organizationId);
			autonomy = policy.autonomy;
		} catch {
			// Typed so a client can resend the call: nothing has run yet.
			return preDispatchUnavailableToolResult(
				"autonomous_policy_unavailable",
				"Autonomous action policy is unavailable; no side effect was executed.",
				5,
			);
		}
	}
	const autonomousDecision = decideAutonomousAction({
		policy: autonomy,
		classId: `tool:${agent.appSlug ?? ""}:${tool.toolId}`,
		risk:
			ownSessionLifecycle || risk === "read"
				? "low"
				: risk === "bounded_write"
					? "medium"
					: risk
						? "high"
						: "unknown",
		content:
			reviewedEffect || certificationStart
				? "reviewed tool effect"
				: ownSessionLifecycle
					? "verified own-session lifecycle"
					: `${agent.appSlug ?? ""}:${tool.toolId}`,
	});
	const wouldAutoApprove =
		(autonomy && autonomousDecision.autoApprove) ||
		configuredApproval === "always" ||
		configuredApproval === "once";
	if (wouldAutoApprove) {
		const latched = await automaticApproval();
		if (latched) return latched;
	}
	// Org standing consent covers bounded actions; Work authorization is separate.
	if (
		autonomy &&
		autonomousDecision.autoApprove &&
		!humanBoundary &&
		!isOwnedChannelBoundary &&
		annotations?.destructiveHint !== true &&
		configuredApproval !== "always" &&
		configuredApproval !== "once" &&
		configuredApproval !== "work_item"
	) {
		return automaticApproval(autonomousDecision.reason, "delegation_autonomy", {
			policyVersion: autonomy.version,
			policyPack: autonomy.policyPack,
		});
	}
	if (
		!humanBoundary &&
		!isOwnedChannelBoundary &&
		!configuredApproval &&
		!autonomy &&
		!callerIsAgent(agent, options?.extra)
	)
		return null;
	// Arguments cannot certify a preview: downstream schemas may discard dryRun.

	// Grant lookup precedes stateless confirmation and input_required.
	// and works identically in the Code Mode inner-sandbox path (no
	// input_required emission involved — it's a single awaited network call,
	// not a client round trip). Only engages when the tool's D1 config declares
	// `approvalPolicy: "once" | "always"`; every other tool (the overwhelming
	// majority, field absent) skips this block entirely and falls through to
	// exactly today's behavior below.
	const grantStage = await lookupGrantStage(
		agent,
		tool,
		options,
		organizationApproval,
	);
	if (grantStage !== undefined) return grantStage;

	const approvalPolicy = readApprovalPolicy(agent, tool);
	const requiresWorkItemAuthorization =
		approvalPolicy === "work_item" &&
		(isOwnedChannelBoundary
			? !callerIsUserPrincipalPath(agent)
			: callerIsAgent(agent, options?.extra));
	if (requiresWorkItemAuthorization) {
		const resolution = await resolveWorkItemAuthorization(
			agent,
			tool,
			options?.args ?? {},
		);
		if (resolution.approved) {
			emitGovernanceAuditEvent(
				agent,
				tool,
				"work_item_approved",
				resolution.reason,
				{
					workItemId: resolution.workItemId,
					authorizationScopeWorkItemId: resolution.authorizationScopeWorkItemId,
					authorizationCommentId: resolution.authorizationCommentId,
					attemptId: resolution.attemptId,
					campaignKey: resolution.campaignKey,
					validUntil: resolution.validUntil,
				},
			);
			console.log(
				`[governance] ${tool.toolId} approved by Work Item ${resolution.workItemId}`,
			);
			// Not traced past the API: the receipt's scope is matched there, and
			// its author is not returned, so the receipt comment is the authority.
			reportApprovalEvidence(options, {
				kind: "work_item_authorization",
				approverId: resolution.authorizationCommentId
					? `work_item_comment:${resolution.authorizationCommentId}`
					: `work_item:${resolution.workItemId ?? "unknown"}`,
				approvedAt: new Date().toISOString(),
				singleUse: false,
				...(resolution.authorizationCommentId
					? { policy: { ruleId: resolution.authorizationCommentId } }
					: {}),
			});
			return null;
		}

		emitGovernanceAuditEvent(
			agent,
			tool,
			"destructive_denied",
			`work_item_authorization:${resolution.reason}`,
			{ workItemId: resolution.workItemId },
		);
		return approvalFailure(
			`Action "${tool.toolId}" was not approved: no current server-attributed authorization receipt from an accountable principal matches the active Work Item and publish scope (${resolution.reason}). No side effect was executed.`,
		);
	}

	if (autonomy || humanBoundary || isOwnedChannelBoundary) {
		const ownerApproval = await ownerToolApproval(agent, tool, options);
		if (ownerApproval !== undefined) return ownerApproval;
	}
	if (autonomy) {
		const reason = humanBoundary
			? "critical or destructive action requires human approval"
			: autonomousDecision.reason;
		emitGovernanceAuditEvent(agent, tool, "destructive_denied", reason);
		return approvalFailure(
			`Human approval required: ${reason}. No approval request was created for this call. Approving a delegation or a code run does not approve the action itself. No side effect was executed.`,
		);
	}

	// A tenant credential or remote MCP connection is authority over a third
	// party, not merely another implementation detail of a scoped Tedix tool.
	// Code Mode has no synchronous approval channel, so once the tedi policy-pack
	// rollout switch is enabled an absent D1 policy must not silently inherit the
	// broad first-party agent self-confirm below. The
	// owning app/tool row must make the posture explicit first; then the existing
	// once/always grant, work-item, explicit-confirmation, and legacy auto-confirm
	// paths retain their established semantics. Tedix-managed MCP hosts stay on
	// the first-party path because their authorization is enforced inside Tedix.
	const unconfiguredThirdPartyTransport = thirdPartyTransport(tool);
	if (
		options?.autoConfirmAgent &&
		callerIsAgent(agent, options.extra) &&
		unconfiguredThirdPartyTransport &&
		readConfiguredApprovalPolicy(agent, tool) === null &&
		(await requiresExplicitThirdPartyApprovalPolicy(agent))
	) {
		emitGovernanceAuditEvent(
			agent,
			tool,
			"destructive_denied",
			"third_party_approval_policy_required",
			{ transport: unconfiguredThirdPartyTransport },
		);
		return approvalFailure(
			`Action "${tool.toolId}" was not approved: destructive ${unconfiguredThirdPartyTransport}-transport tools require an explicit approval policy configured for the app before autonomous Code Mode can execute them. Route this write through Home's parked approval flow or configure the tool's intended approval policy. No side effect was executed.`,
		);
	}

	const confirmation = checkStatelessConfirmation(
		agent,
		tool,
		options,
		configuredApproval,
	);
	if (confirmation !== undefined) return confirmation;
	// Legacy confirmation cannot override a critical or destructive boundary.
	if (
		options?.autoConfirmAgent &&
		callerIsAgent(agent, options?.extra) &&
		!humanBoundary &&
		!configuredApproval &&
		risk === "bounded_write"
	) {
		const actorType = normalizeCallerIdentity(
			agent.callerIdentity ?? { authType: "tedi" },
		).actorType;
		const reason = `autonomous ${actorType} self-approval (Code Mode)`;
		return automaticApproval(reason, "legacy_agent_confirmation", {
			agentAutoConfirm: true,
		});
	}

	// A runner cannot deliver an elicitation to a person. The exact-call approval
	// route binds the request to its admitted Work and designated approver.
	if (runnerSession) {
		if (
			!agent.app?.organizationId ||
			identity.organizationId !== agent.app.organizationId
		)
			return approvalFailure(
				`Action "${tool.toolId}" requires approval. Use a runner enrolled in the tool's organization. No side effect was executed.`,
			);
		if (tool.config?.transport !== "rpc" && tool.config?.transport !== "mcp")
			return approvalFailure(
				`Action "${tool.toolId}" requires approval. Configure the operation as a scoped RPC or connected MCP tool to request approval from a runner. No side effect was executed.`,
			);
		const approval = await ownerToolApproval(agent, tool, options);
		if (approval !== undefined) return approval;
		return approvalFailure(
			`Action "${tool.toolId}" requires approval. Use an enrolled runner with one live Attempt on accepted Work whose accountable owner is an active organization owner or admin. No side effect was executed.`,
		);
	}

	return requestDestructiveConfirmation(agent, tool, options);
}
