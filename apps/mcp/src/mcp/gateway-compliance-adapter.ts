import type { CallToolResult } from "@modelcontextprotocol/server";
import {
	evaluateCall,
	type ApprovalState,
} from "@tedix/agent-governance/compliance";
import type {
	Actor,
	ApprovalEvidence,
	CallDescription,
	CallOutcome,
	ComplianceAdapter,
	ComplianceDecision,
} from "@tedix/agent-governance/types";
import { verifiedPersonalAgent } from "@tedix/api-contract/utils/personal-agent-attribution";
import { uncallableAddress } from "@tedix/mcp-shared/tool-address";
import { NOT_DISPATCHED_META_KEY } from "@tedix/mcp-shared/tool-result";
import { enforceExpectedAnnotations } from "./annotation-enforcement";
import { requireDestructiveToolApproval } from "./destructive-approval";
import { approvalFailure as refusedCall } from "./governance";
import type { SkillConsentCredential } from "./approval-skill-consent";
import { readRetryAfter } from "./gateway-call-utils";
import type { GatewayCallGates, GatewayRefusedCall } from "./gateway-adapters";
import { INPUT_REQUIRED_META_KEY } from "./mrtr";
import { asksForOperationApproval } from "./personal-agent-operations";
import { requestPhaseTimings, timedStep } from "./phase-timings";
import type { AppTool, ServerContext } from "./server-context";
import type { CallerIdentity } from "./caller-identity";
import {
	enforceToolRiskRateLimit,
	resolveToolRiskPolicy,
} from "./tool-risk-policy";

export function describeGatewayCall(
	gates: GatewayCallGates | GatewayRefusedCall,
): CallDescription {
	const policy = resolveToolRiskPolicy({ meta: gates.tool.meta ?? null });
	const identity = gates.agent.callerIdentity;
	const personalAgent = verifiedPersonalAgent(gates.agent.personalAgentSession);
	const actor: Actor = {
		id:
			personalAgent?.agentId ??
			personalAgent?.clientId ??
			identity?.userId ??
			identity?.tediId ??
			identity?.clientId ??
			"anonymous",
		kind: personalAgent
			? "agent"
			: identity?.authType === "tedi"
				? "tedi"
				: identity?.authType === "service"
					? "service"
					: identity?.authType === "external_agent"
						? "agent"
						: identity?.authType === "user" || identity?.authType === "oauth"
							? "user"
							: "system",
		...(gates.agent.app?.organizationId
			? { organizationId: gates.agent.app.organizationId }
			: {}),
	};
	const approvalRequestId =
		gates.approval?.extra?._meta?.["com.tedix/approvalRequestId"];
	return {
		resource: `tool:${gates.tool.toolId}`,
		operation: gates.toolName ?? gates.tool.toolId,
		args: gates.args,
		actor,
		source: {
			surface: gates.surface ?? "mcp_gateway",
			...(personalAgent ? { personalAgentSession: personalAgent } : {}),
			...(gates.agent.traceId ? { traceId: gates.agent.traceId } : {}),
		},
		...(policy
			? { riskTier: policy.riskTier, blastRadius: policy.blastRadius }
			: {}),
		...(gates.annotations?.destructiveHint === true ||
		gates.tool.writeCapability === "destructive"
			? { destructive: true }
			: {}),
		...(typeof approvalRequestId === "string" ? { approvalRequestId } : {}),
		...(gates.tool.title ? { title: gates.tool.title } : {}),
	};
}

export class GatewayComplianceAdapter implements ComplianceAdapter {
	verifiedHomeAgentPrincipalId?: string;
	verifiedHomeConnection?: NonNullable<
		GatewayCallGates["agent"]["callerIdentity"]
	>["verifiedHomeConnection"];
	verifiedOwnerToolUserId?: string;
	verifiedOwnerToolAgent?: CallerIdentity;
	skillConsentCredential?: SkillConsentCredential;
	/**
	 * Evidence from the approval path that let the call through. A path that
	 * consumes its approval during execution sets it then, so read it when the
	 * record is written, and only for an allowed call.
	 */
	approvalEvidence?: ApprovalEvidence;
	/** The gate response for the last refusal, in the shape clients expect. */
	failure: CallToolResult | null = null;
	constructor(private readonly gates: GatewayCallGates) {}

	async check(call: CallDescription): Promise<ComplianceDecision> {
		const context = this.gates.agent.ctx;
		const decision = await (context
			? requestPhaseTimings(context).measure("policy", () =>
					this.checkCurrent(call),
				)
			: this.checkCurrent(call));
		// Every refusal here comes before the tool runs. Say so, so a caller can
		// tell it from a write whose outcome is unknown.
		const refused = this.failure as CallToolResult | null;
		if (refused)
			this.failure = {
				...refused,
				_meta: { ...refused._meta, [NOT_DISPATCHED_META_KEY]: true },
			};
		return decision;
	}
	private async checkCurrent(
		call: CallDescription,
	): Promise<ComplianceDecision> {
		const { agent, tool, annotations, approval } = this.gates;
		this.failure = null;
		this.verifiedHomeAgentPrincipalId = undefined;
		this.verifiedHomeConnection = undefined;
		this.verifiedOwnerToolUserId = undefined;
		this.verifiedOwnerToolAgent = undefined;
		this.skillConsentCredential = undefined;
		this.approvalEvidence = undefined;
		const base = {
			riskTier: call.riskTier,
			blastRadius: call.blastRadius,
			destructive: call.destructive,
			disposition: approval?.tenantPolicyCandidate?.effect.disposition,
		};
		const annotationFailure = enforceExpectedAnnotations(
			agent,
			tool,
			annotations,
			approval?.extra,
		);
		if (annotationFailure) {
			this.failure = annotationFailure;
			return evaluateCall({
				...base,
				annotationViolation: true,
				approval: "not_required",
			});
		}
		const rateFailure = await timedStep(agent, "rate_limit", () =>
			enforceToolRiskRateLimit(agent as ServerContext, tool as AppTool),
		);
		if (rateFailure) {
			this.failure = rateFailure;
			return evaluateCall({
				...base,
				rate: {
					limited: true,
					scope: "organization_caller_app_tool",
					retryAfterSeconds: readRetryAfter(rateFailure),
				},
				approval: "not_required",
			});
		}
		// Before any approval is requested or used up.
		const addressProblem = uncallableAddress(tool.config, this.gates.args, {
			isDev: agent.env?.ENVIRONMENT === "development",
		});
		if (addressProblem) {
			this.failure = refusedCall(
				`Action "${tool.toolId}" cannot be called: ${addressProblem}. No approval was requested or used, and nothing was sent.`,
			);
			return evaluateCall({
				...base,
				approval: "denied",
				approvalReason: "tool_address_uncallable",
			});
		}
		const approvalFailure = await timedStep(agent, "approval", () =>
			requireDestructiveToolApproval(agent, tool, annotations, {
				...approval,
				onSkillConsentVerified: (credential) => {
					this.skillConsentCredential = credential;
				},
				onOwnerToolVerified: (userId) => {
					this.verifiedOwnerToolUserId = userId;
				},
				onOwnerToolAgentVerified: (caller) => {
					this.verifiedOwnerToolAgent = caller;
				},
				onHomeConnectionVerified: (connection) => {
					this.verifiedHomeConnection = connection;
				},
				onHomeAgentVerified: (principalId) => {
					this.verifiedHomeAgentPrincipalId = principalId;
				},
				onApprovalEvidence: (evidence) => {
					this.approvalEvidence = evidence;
				},
			}),
		);
		// Evidence from a path that was later refused is not evidence.
		if (approvalFailure) this.approvalEvidence = undefined;
		let approvalState: ApprovalState;
		if (!approvalFailure) {
			approvalState =
				base.destructive || base.disposition === "ask"
					? "granted"
					: "not_required";
		} else {
			this.failure = approvalFailure;
			approvalState =
				approvalFailure._meta?.[INPUT_REQUIRED_META_KEY] ||
				asksForOperationApproval(approvalFailure)
					? "pending"
					: "denied";
		}
		return evaluateCall({
			...base,
			rate:
				base.riskTier && base.riskTier !== "read"
					? { limited: false, scope: "organization_caller_app_tool" }
					: undefined,
			approval: approvalState,
			approvalRoute:
				agent.callerIdentity?.authType === "tedi" ? "agent" : "human",
		});
	}

	async record(
		_call: CallDescription,
		_decision: ComplianceDecision,
		_outcome: CallOutcome,
	): Promise<void> {
		// The accountability adapter owns the durable ChangeRecord; telemetry is separate.
	}
}
