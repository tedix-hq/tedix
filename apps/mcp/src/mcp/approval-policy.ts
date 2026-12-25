import { resolveServiceBinding } from "./service-binding";
import { readToolSite } from "./tool-config-extensions";
import { normalizeCallerIdentity } from "./caller-identity-resolution";
import { isTedixManagedMcpUrl } from "./managed-mcp-auth";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { WebsiteWorkActionSchema } from "@tedix/api-contract/schemas/mcp-governance";
import type { ApprovalContext, ApprovalTool } from "./governance";

/**
 * Declarative approval-policy override read from the tool's D1 `config` row
 * (`ToolConfig.approvalPolicy` — see `packages/api-contract/src/schemas/
 * tools.ts`). Fail-soft: any absent/malformed/unexpected value reads as `null`
 * ("never" — no grant lookup, unchanged elicitation behavior). Never throws.
 */
export function isTedixOwnedChannelPublishBoundary(
	agent: ApprovalContext,
	tool: ApprovalTool,
): boolean {
	const config = isRecord(tool.config) ? tool.config : {};
	const declared = config.ownedChannelPublish;
	if (!isRecord(declared)) return false;
	// Declared `connectionLabels` name the CMS sites this publisher owns. Test
	// the site and any stored label: a match on either keeps the call gated.
	const labels = [
		readToolSite(config, undefined),
		config._aggregateConnectionLabel ?? agent.connectionLabel,
	].flatMap((label) =>
		typeof label === "string" ? [label.trim().toLowerCase()] : [],
	);
	const ownedLabels = declared.connectionLabels;
	return (
		(Array.isArray(declared.routes) &&
			declared.routes.includes(`${agent.appSlug ?? ""}:${tool.toolId}`)) ||
		(Array.isArray(ownedLabels) &&
			labels.some((label) => ownedLabels.includes(label)))
	);
}

export function readApprovalPolicy(
	agent: ApprovalContext,
	tool: ApprovalTool,
): "once" | "always" | "work_item" | null {
	// Load-bearing invariant: every route an organization declares for its
	// owned-channel publisher must remain fail-closed even while versioned aggregate caches converge.
	if (isTedixOwnedChannelPublishBoundary(agent, tool)) {
		return "work_item";
	}
	const configured = readConfiguredApprovalPolicy(agent, tool);
	return configured === "never" ? null : configured;
}

export function readConfiguredApprovalPolicy(
	agent: ApprovalContext,
	tool: ApprovalTool,
): "once" | "always" | "never" | "work_item" | null {
	const config = tool.config;
	if (!config || typeof config !== "object" || Array.isArray(config)) {
		return null;
	}
	const record = config as Record<string, unknown>;
	const scoped = record.approvalPolicies;
	const scopedValue =
		scoped && typeof scoped === "object" && !Array.isArray(scoped)
			? (scoped as Record<string, unknown>)[
					`${agent.appSlug ?? ""}:${tool.toolId}`
				]
			: undefined;
	if (
		scopedValue === "once" ||
		scopedValue === "always" ||
		scopedValue === "work_item"
	) {
		return scopedValue;
	}
	if (scopedValue === "never") return "never";
	const raw = record.approvalPolicy;
	return raw === "once" ||
		raw === "always" ||
		raw === "never" ||
		raw === "work_item"
		? raw
		: null;
}

export function thirdPartyTransport(
	tool: ApprovalTool,
): "external" | "mcp" | null {
	const config = tool.config;
	if (!config || typeof config !== "object" || Array.isArray(config)) {
		return null;
	}
	const record = config as Record<string, unknown>;
	if (record.transport === "external") return "external";
	if (record.transport !== "mcp") return null;

	const serverUrl = record.mcpServerUrl;
	return typeof serverUrl === "string" && isTedixManagedMcpUrl(serverUrl)
		? null
		: "mcp";
}

export async function requiresExplicitThirdPartyApprovalPolicy(
	agent: ApprovalContext,
): Promise<boolean> {
	const organizationId = agent.app?.organizationId;
	const tediId = agent.callerIdentity?.tediId;
	const apiClient = agent.apiClient;
	if (!organizationId || !tediId || !apiClient) return false;

	try {
		const policy = await apiClient.mcpGovernance.resolveAgentTransportPolicy({
			organizationId,
			tediId,
		});
		return policy.requireExplicitApprovalPolicy === true;
	} catch (error) {
		// This is a staged rollout whose absent/unavailable state deliberately
		// preserves the prior behavior. The D1 tool policy remains independently
		// authoritative whenever one is configured.
		console.warn(
			`[governance] third-party transport policy lookup failed for tedi ${tediId}; preserving rollout default:`,
			error,
		);
		return false;
	}
}

/**
 * MCP-gateway grant fast path (Batch 4 — isolated from the kernel
 * write-proposal approval system). Resolves in a single round trip to
 * `apps/api` (apps/mcp has no general `@tedix/db` access) via
 * `agent.apiClient.mcpGovernance.resolveToolApprovalGrant`, which atomically
 * finds-and-(if "once")-consumes the grant server-side — so this never leaves
 * a two-step race window.
 *
 * `null` means no grant policy applies. A configured grant policy returns an
 * explicit denial on missing prerequisites, lookup failure, or non-approval;
 * the caller must not fall through to another approval path.
 */
export async function tryResolveApprovalGrant(
	agent: ApprovalContext,
	tool: ApprovalTool,
): Promise<
	| { approved: true; grantId: string; grantKind: "once" | "always" }
	| { approved: false }
	| null
> {
	const grantKind = readApprovalPolicy(agent, tool);
	if (!grantKind || grantKind === "work_item") return null;

	const organizationId = agent.app?.organizationId;
	const appSlug = agent.appSlug;
	const apiClient = agent.apiClient;
	const callerIdentity = agent.callerIdentity;
	if (!organizationId || !appSlug || !apiClient || !callerIdentity) {
		return { approved: false };
	}

	const subjectId = normalizeCallerIdentity(callerIdentity).actorId;
	if (!subjectId) return { approved: false };

	try {
		const result = await apiClient.mcpGovernance.resolveToolApprovalGrant({
			organizationId,
			subjectId,
			appSlug,
			toolId: tool.toolId,
			grantKind,
		});
		if (result?.approved && result.grantId) {
			return { approved: true, grantId: result.grantId, grantKind };
		}
		return { approved: false };
	} catch (error) {
		// Network/API failure cannot weaken the configured policy.
		console.warn(
			`[governance] grant lookup failed for ${tool.toolId}; denying:`,
			error,
		);
		return { approved: false };
	}
}

/**
 * An organization admin let this declared action type run without asking
 * ("comment on issues without asking"). Approves only for a caller of the
 * tool's own organization, when no "ask me" correction covers the tool or
 * type, and the API finds a current opt-in. Any failure keeps the gate.
 */
export async function resolveActionTypeOptIn(
	agent: ApprovalContext,
	tool: ApprovalTool,
	actionType: string,
): Promise<{ grantId: string | null } | null> {
	const organizationId = agent.app?.organizationId;
	const governance = agent.apiClient?.mcpGovernance;
	if (
		!organizationId ||
		agent.callerIdentity?.organizationId !== organizationId ||
		!governance?.resolveActionTypeOptIn
	)
		return null;
	try {
		const policy = await governance.resolveAgentTransportPolicy?.({
			organizationId,
			...(agent.callerIdentity.tediId
				? { tediId: agent.callerIdentity.tediId }
				: {}),
		});
		const askForClasses = policy?.autonomy?.askForClasses ?? [];
		if (
			askForClasses.includes("*") ||
			askForClasses.includes(`tool:${agent.appSlug ?? ""}:${tool.toolId}`) ||
			askForClasses.includes(`action_type:${actionType}`)
		)
			return null;
		const optIn = await governance.resolveActionTypeOptIn({
			organizationId,
			actionType,
		});
		return optIn.approved ? { grantId: optIn.grantId } : null;
	} catch {
		// Without a verified opt-in the normal gates below decide.
		return null;
	}
}

interface WorkItemAuthorizationResolution {
	approved: boolean;
	reason: string;
	workItemId: string | null;
	authorizationScopeWorkItemId: string | null;
	authorizationCommentId: string | null;
	attemptId: string | null;
	campaignKey: string | null;
	validUntil: string | null;
}

/**
 * Resolve the special fail-closed autonomous publishing lane. Unlike the
 * generic grant fast path, a denial here is terminal for an agent caller:
 * it must never fall through to Code Mode's broad agent self-confirmation.
 */
export async function resolveWorkItemAuthorization(
	agent: ApprovalContext,
	tool: ApprovalTool,
	args: Record<string, unknown>,
): Promise<WorkItemAuthorizationResolution> {
	const unavailable = (reason: string): WorkItemAuthorizationResolution => ({
		approved: false,
		reason,
		workItemId: null,
		authorizationScopeWorkItemId: null,
		authorizationCommentId: null,
		attemptId: null,
		campaignKey: null,
		validUntil: null,
	});
	const organizationId = agent.app?.organizationId;
	const appSlug = agent.appSlug;
	const apiClient = agent.apiClient;
	const callerIdentity = agent.callerIdentity;
	if (!organizationId || !appSlug || !apiClient || !callerIdentity) {
		return unavailable("authorization_context_unavailable");
	}
	const subjectId = normalizeCallerIdentity(callerIdentity).actorId;
	if (!subjectId) return unavailable("authorization_subject_unavailable");

	const config = tool.config;
	const site = readToolSite(config, agent.connectionLabel);
	const action = WebsiteWorkActionSchema.safeParse(config?.mcpToolName);
	const websiteCall =
		site &&
		action.success &&
		config?.transport === "mcp" &&
		typeof config.mcpServerUrl === "string" &&
		config.tenantMcpEndpointRequired !== true &&
		agent.env?.CMS &&
		resolveServiceBinding(config.mcpServerUrl, agent.env) === agent.env.CMS &&
		callerIdentity.authType === "external_agent" &&
		!callerIdentity.ownerHostSessionId &&
		callerIdentity.externalAgentPrincipalId &&
		callerIdentity.externalAgentSessionId &&
		callerIdentity.organizationId === organizationId
			? ({
					site,
					action: action.data,
					sessionId: callerIdentity.externalAgentSessionId,
				} as const)
			: undefined;
	try {
		return await apiClient.mcpGovernance.resolveWorkItemAuthorization({
			organizationId,
			subjectId,
			appSlug,
			toolId: tool.toolId,
			...(websiteCall ? { websiteCall } : {}),
			args,
		});
	} catch (error) {
		console.warn(
			`[governance] work-item authorization lookup failed for ${tool.toolId}:`,
			error,
		);
		return unavailable("authorization_lookup_failed");
	}
}
