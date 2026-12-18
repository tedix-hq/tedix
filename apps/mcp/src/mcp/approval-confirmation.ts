import type { CallToolResult } from "@modelcontextprotocol/server";
import { clientDeclaresFormElicitation } from "@tedix/mcp-shared/protocol";
import { hashValue } from "@tedix/agent-governance/hash";
import {
	buildApprovalInputRequest,
	resolveRequestStateKey,
	verifyRequestState,
	readInputResponses,
	buildInputRequiredResult,
} from "./mrtr";
import {
	type ApprovalContext,
	type ApprovalTool,
	type DestructiveApprovalOptions,
	approvalFailure,
	callerActorId,
	reportApprovalEvidence,
	emitGovernanceAuditEvent,
} from "./governance";
import { readApprovalPolicy } from "./approval-policy";
import {
	callerIsAgent,
	servingConnectionIsModern,
} from "./approval-caller-checks";
import { approvalReason, evidenceReason } from "./destructive-approval-stages";

export async function requestDestructiveConfirmation(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
): Promise<CallToolResult | null> {
	const extra = options?.extra;
	const modern = servingConnectionIsModern(extra);
	const allowSyncMrtr = options?.allowSyncMrtr !== false;
	const displayName = tool.title?.trim() || tool.toolId;

	// ── Synchronous MRTR (input_required round-trip) ──
	// This approval request uses form elicitation. Code Mode permits the
	// round-trip only before any tool has dispatched.
	if (
		allowSyncMrtr &&
		(clientDeclaresFormElicitation(extra?._meta) ?? !modern) &&
		(callerIsAgent(agent, extra) || modern)
	) {
		const responses = readInputResponses(extra);
		// First touch (no echoed state) → ask for approval via input_required.
		if (!responses) {
			return buildInputRequiredResult(
				agent,
				tool,
				displayName,
				options?.requestBinding,
			);
		}
		// Retry: the requestState MUST verify (integrity-tagged, bound to this
		// tool + org, unexpired) before the gate opens.
		const verification = await verifyRequestState({
			requestState: responses.requestState,
			toolId: tool.toolId,
			organizationId: agent.app?.organizationId ?? "",
			subjectUserId: agent.callerIdentity?.userId,
			requestBinding: options?.requestBinding,
			signingKey: resolveRequestStateKey(
				agent.env as { PLATFORM_SERVICE_TOKEN?: string } | undefined,
			),
		});
		if (!verification.ok) {
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_denied",
				`invalid_request_state:${verification.reason}`,
			);
			return approvalFailure(
				`Action "${tool.toolId}" was not approved: the requestState is invalid (${verification.reason}). Re-issue the call to obtain a fresh approval round. No side effect was executed.`,
			);
		}
		const reason = approvalReason(responses.content);
		if (!reason) {
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_denied",
				"missing_reason",
			);
			return approvalFailure(
				`Action "${tool.toolId}" was not approved because a reason is required. No side effect was executed.`,
			);
		}
		emitGovernanceAuditEvent(agent, tool, "destructive_approved", reason);
		console.log(
			`[governance] ${tool.toolId} approved via sync-MRTR with reason: ${reason}`,
		);
		// The answerer saw the input request `buildApprovalInputRequest`
		// builds for this display name; the same call rebuilds it here. The
		// signed state stays valid for its lifetime, so it is not single use.
		reportApprovalEvidence(options, {
			kind: "elicitation",
			approverId: callerActorId(agent),
			approvedAt: new Date().toISOString(),
			presentedHash: await hashValue(buildApprovalInputRequest(displayName)),
			...(verification.payload.binding && options?.requestBindingArgsHash
				? { boundArgsHash: options.requestBindingArgsHash }
				: {}),
			singleUse: false,
			reason: evidenceReason(reason),
		});
		return null;
	}

	if (modern) {
		emitGovernanceAuditEvent(
			agent,
			tool,
			"destructive_denied",
			"elicitation_unsupported_modern",
		);
		return approvalFailure(
			`Action "${tool.toolId}" requires approval. Use an elicitation-capable client and a separate Code Mode call before any other tool dispatch. No side effect was executed.`,
		);
	}

	// Request-scoped transports cannot deliver server-to-client requests.
	emitGovernanceAuditEvent(
		agent,
		tool,
		"destructive_denied",
		"elicitation_unavailable",
	);
	console.warn(
		`[governance] ${tool.toolId} destructive approval unavailable; denied before side effect`,
	);
	return approvalFailure(
		`Action "${tool.toolId}" was not approved because destructive approval is unavailable. No side effect was executed. Retry with confirmDestructive:true and a non-empty reason, or use a client that can fulfil the input_required round-trip.`,
	);
}

export function checkStatelessConfirmation(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
	configuredApproval: ReturnType<typeof readApprovalPolicy>,
): CallToolResult | null | undefined {
	// Stateless command clients have no reverse request channel for legacy
	// elicitation. Let a destructive tool opt into a one-round confirmation by
	// declaring `confirmDestructive` in its own schema and sending it alongside a
	// non-empty reason. This is still explicit, auditable consent; omitted/false
	// values continue through MRTR/elicitation and fail closed when unavailable.
	if (
		options?.args?.confirmDestructive === true &&
		!configuredApproval &&
		!callerIsAgent(agent, options.extra)
	) {
		const reason = approvalReason({ reason: options.args.reason });
		if (!reason) {
			emitGovernanceAuditEvent(
				agent,
				tool,
				"destructive_denied",
				"missing_reason",
			);
			return approvalFailure(
				`Action "${tool.toolId}" was not approved because a reason is required. No side effect was executed.`,
			);
		}
		emitGovernanceAuditEvent(agent, tool, "destructive_approved", reason);
		console.log(
			`[governance] ${tool.toolId} approved via explicit stateless confirmation with reason: ${reason}`,
		);
		reportApprovalEvidence(options, {
			kind: "self_confirmation",
			approverId: callerActorId(agent),
			approvedAt: new Date().toISOString(),
			singleUse: false,
			reason: evidenceReason(reason),
		});
		return null;
	}

	return undefined;
}
