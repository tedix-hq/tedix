import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";
import { gateDecisionMetadata } from "./gate-decision";
import { homeCallMetadata } from "./home-connection-binding";
import { reviewedConnectedEffect } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import {
	parseToolPolicyMetadata,
	type ToolBlastRadius,
	type ToolOperationalRiskTier,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import { declaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
import { serializeException } from "@tedix/worker-kit/logger";
import { createMcpLogger } from "../log";
import {
	MCP_PRINCIPAL_LIMIT,
	redactRateLimitKey,
	type RateLimiter,
} from "../middleware/rate-limit";
import { normalizeCallerIdentity } from "./caller-identity-resolution";
import { connectedProviderId } from "@tedix/mcp-shared/auth/tool-scopes";
import type { AppTool, ServerContext } from "./server-context";

const log = createMcpLogger("mcp.tool_risk");

export interface ToolRiskPolicy {
	riskTier: ToolOperationalRiskTier;
	blastRadius: ToolBlastRadius;
	argumentPolicy?: string;
	requiredRole?: "owner" | "admin_or_owner";
}

export function resolveToolRiskPolicy(
	tool: Pick<AppTool, "meta">,
): ToolRiskPolicy | null {
	const policy = parseToolPolicyMetadata(tool.meta as Record<string, unknown>);
	return policy?.riskTier && policy.blastRadius
		? {
				riskTier: policy.riskTier,
				blastRadius: policy.blastRadius,
				...(policy.requiredRole ? { requiredRole: policy.requiredRole } : {}),
				...(policy.argumentPolicy
					? { argumentPolicy: policy.argumentPolicy }
					: {}),
			}
		: null;
}

/** Impact of an applied write, using the registered tool and route declarations. */
export function isHighRiskWrite(
	tool: Pick<AppTool, "meta" | "config" | "writeCapability" | "publicEgress">,
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
): boolean {
	const policy = parseToolPolicyMetadata(tool.meta as Record<string, unknown>);
	const tier = policy?.riskTier;
	if (
		tool.writeCapability === "read" ||
		tier === "read" ||
		annotations?.readOnlyHint === true
	)
		return false;
	const endpoint =
		tool.config?.transport === "rpc" ? tool.config.endpoint : undefined;
	return (
		tool.writeCapability === "destructive" ||
		annotations?.destructiveHint === true ||
		tier === "high_impact_write" ||
		tier === "external_side_effect" ||
		((tool.writeCapability === "write" ||
			annotations?.readOnlyHint === false) &&
			(tool.publicEgress ||
				policy?.risk === "high" ||
				policy?.risk === "critical" ||
				(typeof endpoint === "string" &&
					CONTRACT_MCP_ROUTES.get(endpoint)?.writeRisk === "high")))
	);
}

type ClassifiedTool = Pick<AppTool, "toolId" | "config" | "meta"> &
	Partial<Pick<AppTool, "writeCapability">>;

function reviewedEffectFor(tool: ClassifiedTool) {
	return tool.config?.transport === "mcp"
		? reviewedConnectedEffect({
				providerId: connectedProviderId(tool),
				toolName:
					typeof tool.config.mcpToolName === "string"
						? tool.config.mcpToolName
						: undefined,
			})
		: undefined;
}

/**
 * Make a listed policy state the row's declared class, or none. Stored
 * metadata may not speak for the write-class column.
 */
export function setWireToolClassDeclaration(
	meta: Record<string, unknown>,
	tool: ClassifiedTool,
): void {
	const raw = meta["com.tedix/policy"];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
	const {
		declared: _declared,
		writeCapability: _writeCapability,
		...policy
	} = raw as Record<string, unknown>;
	const declared = reviewedEffectFor(tool) ? null : declaredToolClass(tool);
	meta["com.tedix/policy"] = declared
		? { ...policy, declared: true, writeCapability: declared.writeCapability }
		: policy;
}

/** The bounded approval facts shared by native and Code Mode discovery. */
export function toolApprovalMetadata(
	tool: ClassifiedTool,
	isDev: boolean,
): Record<string, unknown> {
	const providerId = connectedProviderId(tool);
	const effect = reviewedEffectFor(tool);
	// The stored column travels with the marker, so the reader never has to
	// trust a write class written into metadata.
	const declared = effect ? null : declaredToolClass(tool);
	const policy = effect
		? { riskTier: effect, blastRadius: "single_resource" }
		: declared
			? {
					...resolveToolRiskPolicy(tool),
					declared: true,
					writeCapability: declared.writeCapability,
				}
			: resolveToolRiskPolicy(tool);
	const requiredRole = parseToolPolicyMetadata(
		tool.meta as Record<string, unknown>,
	)?.requiredRole;
	return {
		...homeCallMetadata(tool.config, isDev),
		...(policy || requiredRole
			? {
					"com.tedix/policy": {
						...policy,
						...(requiredRole ? { requiredRole } : {}),
					},
				}
			: {}),
		...(providerId &&
		tool.config?.transport === "mcp" &&
		typeof tool.config.mcpToolName === "string"
			? {
					"com.tedix/connectedTool": {
						providerId,
						toolName: tool.config.mcpToolName,
					},
				}
			: {}),
	};
}

export function toolRiskAuditMetadata(
	tool: Pick<AppTool, "meta">,
): Record<string, string> {
	const policy = resolveToolRiskPolicy(tool);
	return policy
		? { riskTier: policy.riskTier, blastRadius: policy.blastRadius }
		: { riskTier: "unclassified", blastRadius: "unclassified" };
}

/** Mirrors `MCP_WRITE_RATE_LIMITER` and `MCP_HIGH_RISK_RATE_LIMITER` in cloudflare.config.ts. */
const WRITE_BUDGET = { limit: 30, windowSeconds: 60 };
const HIGH_RISK_BUDGET = { limit: 5, windowSeconds: 60 };
const RISK_TIER_BUDGETS: Record<
	Exclude<ToolOperationalRiskTier, "read">,
	{ limit: number; windowSeconds: number }
> = {
	bounded_write: WRITE_BUDGET,
	high_impact_write: HIGH_RISK_BUDGET,
	external_side_effect: HIGH_RISK_BUDGET,
};

export async function enforceToolRiskRateLimit(
	agent: ServerContext,
	tool: AppTool,
): Promise<{
	content: Array<{ type: "text"; text: string }>;
	isError: true;
	_meta: Record<string, unknown>;
} | null> {
	const policy = resolveToolRiskPolicy(tool);
	if (!policy || policy.riskTier === "read") return null;
	const bindings = agent.env as CloudflareEnv & {
		MCP_PRINCIPAL_RATE_LIMITER?: RateLimiter;
		MCP_WRITE_RATE_LIMITER?: RateLimiter;
		MCP_HIGH_RISK_RATE_LIMITER?: RateLimiter;
	};
	const runnerLimiter =
		policy.riskTier === "bounded_write" &&
		tool.config?.transport === "rpc" &&
		(tool.config.endpoint === "workItems/appendAttemptSteps" ||
			tool.config.endpoint === "machines/claimToolCalls" ||
			tool.config.endpoint === "machines/claimSharedBrowserCalls")
			? bindings.MCP_PRINCIPAL_RATE_LIMITER
			: undefined;
	const limiter =
		runnerLimiter ??
		(policy.riskTier === "bounded_write"
			? bindings.MCP_WRITE_RATE_LIMITER
			: bindings.MCP_HIGH_RISK_RATE_LIMITER);
	if (!limiter) return null;

	const caller = normalizeCallerIdentity(
		agent.callerIdentity ?? { authType: "anonymous" },
	);
	const actorId = caller.actorId ?? "anonymous";
	const key = [
		// This binding also serves request ceilings, with different keys.
		...(runnerLimiter ? ["tool-risk"] : []),
		agent.app?.organizationId ?? "unknown-org",
		actorId,
		agent.appSlug ?? "unknown-app",
		tool.toolId,
	].join(":");

	try {
		const { success } = await limiter.limit({ key });
		if (success) return null;
	} catch (error) {
		log.error("Tool risk rate limiter failed; allowing request", {
			event: "tool_risk.rate_limit_unavailable",
			appId: agent.appId,
			toolName: tool.toolId,
			traceId: agent.traceId,
			outcome: "unavailable",
			error: redactRateLimitKey(serializeException(error), key),
		});
		return null;
	}

	const budget = runnerLimiter
		? {
				limit: MCP_PRINCIPAL_LIMIT.requestsPerMinute,
				windowSeconds: MCP_PRINCIPAL_LIMIT.windowSeconds,
			}
		: RISK_TIER_BUDGETS[policy.riskTier];
	return {
		content: [
			{
				type: "text",
				text: `Tool rate limit exceeded for ${policy.riskTier}: ${tool.toolId} allows ${budget.limit} calls per ${budget.windowSeconds} seconds for one caller in this organization (per-tool risk limiter, keyed by organization, caller, app and tool). No side effect was executed for this call. Wait ${budget.windowSeconds} seconds (retryAfter: ${budget.windowSeconds}) before calling ${tool.toolId} again and retry only the calls that did not succeed; other tools have their own budgets.`,
			},
		],
		isError: true,
		_meta: {
			"com.tedix/security": {
				...gateDecisionMetadata("risk_rate_limit", "deny", "tool_rate_limited"),
				denialReason: "tool_rate_limited",
				...policy,
				rateLimit: {
					limiter: "tool_risk",
					scope: "organization_caller_app_tool",
					limit: budget.limit,
					windowSeconds: budget.windowSeconds,
					// The limiter binding reports no reset time; one full window is
					// the conservative wait.
					retryAfterSeconds: budget.windowSeconds,
				},
			},
		},
	};
}
