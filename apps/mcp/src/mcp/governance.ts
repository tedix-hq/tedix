import type { resolveTenantProfileCandidate } from "./tenant-profile-candidate";
import type { resolveNativePolicyCandidate } from "./tenant-native-candidate";
import { gateDecisionMetadata } from "./gate-decision";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { SensitiveDataEgressApproval } from "@tedix/api-contract/schemas/sensitive-data-latch";
import { hashValue } from "@tedix/agent-governance/hash";
import type { ApprovalEvidence } from "@tedix/agent-governance/types";
import type { AppTool, ServerContext } from "./server-context";
import type { CallerIdentity } from "./caller-identity";
import type { SkillConsentCredential } from "./approval-skill-consent";
import type { PersonalAgentOperationCall } from "./personal-agent-operations";
import { toolRiskAuditMetadata } from "./tool-risk-policy";
import { emitMcpAuditEvent, type McpEvent } from "./utils/analytics";

export type ApprovalContext = Pick<ServerContext, "server"> &
	Partial<
		Pick<
			ServerContext,
			| "env"
			| "ctx"
			| "appId"
			| "appSlug"
			| "app"
			| "appMetadata"
			| "callerIdentity"
			| "traceId"
			| "apiClient"
		>
	>;

export type ApprovalTool = Pick<AppTool, "toolId" | "title"> &
	Partial<
		Pick<
			AppTool,
			| "config"
			| "authRequired"
			| "visibility"
			| "meta"
			| "actionType"
			| "writeCapability"
			| "publicEgress"
			| "annotations"
			| "id"
		>
	>;

export interface DestructiveApprovalOptions {
	checkReplayInput?: () => Promise<string | null>;
	/** Gateway-derived binding, never a public tool argument. */
	sensitiveDataEgress?: SensitiveDataEgressApproval;
	/** Per-call receipt provenance, delivered only after successful consumption. */
	onHomeAgentVerified?: (principalId: string) => void;
	onHomeConnectionVerified?: (connection: {
		binding: string;
		organizationId: string;
		startedByPerson?: true;
	}) => void;
	onOwnerToolVerified?: (userId: string) => void;
	onOwnerToolAgentVerified?: (caller: CallerIdentity) => void;
	onSkillConsentVerified?: (credential: SkillConsentCredential) => void;
	/** Set on a direct tool call, where an approved operation can be claimed. */
	personalAgentOperation?: PersonalAgentOperationCall;
	/** Server-projected callable, rather than an aggregate tool's wire id. */
	toolName?: string;
	/** Bind an elicited approval's retry to the exact call (see `textToolRequestBinding`). */
	requestBinding?: string;
	/** The change record's `argsHash` of the call `requestBinding` covers, for the approval evidence. */
	requestBindingArgsHash?: string;
	/**
	 * Receives evidence of the approval that let this call through, once the
	 * approval is final (for paths that consume it during execution, then).
	 * Recording only: it never changes a decision.
	 */
	onApprovalEvidence?: (evidence: ApprovalEvidence) => void;
	/** Retry metadata. Canonical params are adapted by the stateless transport. */
	extra?: { _meta?: Record<string, unknown> };
	/** Parsed tool arguments bound to this approval request. */
	args?: Record<string, unknown>;
	/** Server-resolved candidate, never MCP arguments or metadata. */
	tenantPolicyCandidate?: NonNullable<
		Awaited<ReturnType<typeof resolveTenantProfileCandidate>>
	>;
	nativePolicyCandidate?: NonNullable<
		Awaited<ReturnType<typeof resolveNativePolicyCandidate>>
	>;
	/**
	 * Allow synchronous MRTR. Code Mode enables it only before any dispatch,
	 * when replaying the program cannot repeat a previous side effect.
	 */
	allowSyncMrtr?: boolean;
	/**
	 * Legacy agent confirmation for non-critical tools only. Critical actions,
	 * destructive hints, and explicit tool approval policies remain gated.
	 */
	autoConfirmAgent?: boolean;
}

export function approvalFailure(text: string): CallToolResult {
	return {
		content: [{ type: "text", text }],
		isError: true,
	};
}

/** The caller's id as the change record names its actor. */
export function callerActorId(
	agent: Pick<ApprovalContext, "callerIdentity">,
): string {
	const identity = agent.callerIdentity;
	return (
		identity?.userId ?? identity?.tediId ?? identity?.clientId ?? "anonymous"
	);
}

/**
 * `hashValue` of the arguments an approval path sent for matching, after the
 * same JSON round trip the API receives. The change record's `argsHash` is
 * `hashValue` of the call's arguments, so the two are equal exactly when the
 * approval covered the recorded arguments. The API matches with its own
 * `canonicalDigest`; that is a different function, which serializes plain
 * JSON identically, and it is never stored here.
 */
export async function approvalArgsHash(
	args: Record<string, unknown> | undefined,
): Promise<string> {
	return hashValue(JSON.parse(JSON.stringify(args ?? {})));
}

/** Hand evidence to the caller's recorder; a failing recorder never changes the decision. */
export function reportApprovalEvidence(
	options: Pick<DestructiveApprovalOptions, "onApprovalEvidence"> | undefined,
	evidence: ApprovalEvidence,
): void {
	try {
		options?.onApprovalEvidence?.(evidence);
	} catch {
		// Evidence is recorded alongside the call; it is not part of the decision.
	}
}

export function callToolResultText(result: CallToolResult): string {
	return (
		result.content.find((item) => item.type === "text")?.text ??
		"Tool call did not complete."
	);
}

type GovernanceOutcome =
	| "destructive_approved"
	| "destructive_denied"
	| "grant_approved"
	| "work_item_approved";

export function emitGovernanceAuditEvent(
	agent: ApprovalContext,
	tool: ApprovalTool,
	outcome: GovernanceOutcome,
	reason: string,
	extraMetadata?: Record<string, unknown>,
	userId = agent.callerIdentity?.userId,
): void {
	// Skip audit emission when the approval context lacks the platform-level
	// fields (e.g. governance tests that stub `server` only). The audit emitter
	// also no-ops without appId/organizationId — this keeps the runtime path
	// faithful while letting unit tests focus on elicitation behaviour.
	if (!agent.env || !agent.ctx || !agent.appId) return;

	const event: McpEvent = {
		timestamp: new Date().toISOString(),
		eventType: "tool_call",
		appId: agent.appId,
		appSlug: agent.appSlug,
		organizationId: agent.app?.organizationId,
		toolName: tool.toolId,
		userId,
		clientId: agent.callerIdentity?.clientId,
		authType: agent.callerIdentity?.authType,
		traceId: agent.traceId,
		success: outcome !== "destructive_denied",
		...(outcome === "destructive_denied" && {
			errorCode: "DESTRUCTIVE_GATE_DENIED",
		}),
		metadata: {
			...gateDecisionMetadata(
				"destructive_approval",
				outcome === "destructive_denied" ? "deny" : "allow",
				outcome,
			),
			governance: outcome,
			reason,
			...toolRiskAuditMetadata({ meta: tool.meta ?? null }),
			...extraMetadata,
		},
	};
	const waitUntil = agent.ctx.waitUntil.bind(agent.ctx);
	emitMcpAuditEvent(agent.env, event, waitUntil);
}

export function callerIsUserPrincipalPath(agent: ApprovalContext): boolean {
	const identity = agent.callerIdentity;
	if (!identity) return false;
	if (identity.authType === "user") return true;
	return (
		identity.authType === "oauth" &&
		!identity.tediId &&
		!identity.externalAgentPrincipalId
	);
}
