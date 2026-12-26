import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";
import { delegatedMachineScopes } from "@tedix/mcp-shared/auth/scopes";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { resolveMcpToolRequiredScopes } from "@tedix/mcp-shared/auth/tool-scopes";
import { isUntrustedTransport } from "@tedix/mcp-shared/content-sanitize";
import { createMcpLogger } from "../log";
import { gateDecisionMetadata } from "./gate-decision";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import { readToolConfigExtension } from "./tool-config-extensions";
import { findSecretValuePattern } from "./utils/secret-egress-scan";
import { readWorkflowReturnedReferences } from "./workflow-returned-references";

const log = createMcpLogger("mcp.secret_egress");

type SecretEgressContext = Pick<
	ToolExecutionContext<ToolConfig>,
	| "apiClient"
	| "app"
	| "config"
	| "publicEgress"
	| "secretEgressDecision"
	| "toolInputSchema"
> &
	Partial<Pick<ToolExecutionContext<ToolConfig>, "env" | "callerIdentity">>;

export async function checkSecretEgress(
	input: Record<string, unknown>,
	ctx: SecretEgressContext,
	/** Strings this same tool namespace returned earlier in the Code Mode run. */
	returnedValues?: ReadonlySet<string>,
): Promise<RpcToolResult | null> {
	if (ctx.secretEgressDecision?.gateDecision === "allow") return null;
	const config = ctx.config;
	const ownTediCall =
		!ctx.publicEgress &&
		typeof readToolConfigExtension(config, "_aggregateTediId") === "string" &&
		typeof ctx.app.organizationId === "string" &&
		readToolConfigExtension(config, "_aggregateTediOrgId") ===
			ctx.app.organizationId;
	if (
		ownTediCall ||
		(!ctx.publicEgress && !isUntrustedTransport(config?.transport))
	)
		return null;

	const workflowValues = await readWorkflowReturnedReferences(input, ctx);
	if (workflowValues?.size)
		returnedValues = new Set([...(returnedValues ?? []), ...workflowValues]);
	const secretPattern = findSecretValuePattern(
		input,
		ctx.toolInputSchema,
		returnedValues,
	);
	if (!secretPattern) {
		// Record that a returned reference was admitted so the handler's own
		// scan of the same call does not deny it again.
		if (
			returnedValues?.size &&
			findSecretValuePattern(input, ctx.toolInputSchema)
		)
			ctx.secretEgressDecision = gateDecisionMetadata(
				"secret_egress",
				"allow",
				"returned_by_same_tool",
			);
		return null;
	}

	let mode: "block" | "warn" = "block";
	const organizationId = ctx.app.organizationId;
	if (organizationId && ctx.apiClient) {
		try {
			mode = (
				await ctx.apiClient.mcpGovernance.resolveSecretEgressPolicy({
					organizationId,
				})
			).mode;
		} catch (error) {
			log.warn("Could not read secret egress policy; blocking tool call", {
				event: "secret_egress.policy_read_failed",
				organizationId,
				error,
			});
		}
	}
	ctx.secretEgressDecision = {
		...gateDecisionMetadata(
			"secret_egress",
			mode === "warn" ? "allow" : "deny",
			mode === "warn" ? "secret_detected_warn" : "secret_detected",
		),
		secretPattern,
		policyMode: mode,
		...(mode === "block" ? { denialReason: "SECRET_EGRESS_DENIED" } : {}),
	};
	if (mode === "warn") return null;

	return {
		status: 403,
		data: {
			code: "SECRET_EGRESS_DENIED",
			retryable: false,
			error: `Tool call blocked before public egress through the "${config?.transport ?? "rpc"}" transport: arguments matched the ${secretPattern} pattern. Remove the secret and retry.`,
		},
	};
}

/** The approved tool's required scopes plus their machine translations. */
export function homeApprovedToolScopes(
	toolId: string,
	config: ToolConfig,
	transport: string,
	mcpConfig: Record<string, unknown> | undefined,
	args: Record<string, unknown>,
	readOnlyHint: boolean | undefined,
): string[] {
	const tool = {
		toolId,
		config: config as unknown as Record<string, unknown>,
		toolTypeId: transport,
		...(readOnlyHint !== undefined ? { annotations: { readOnlyHint } } : {}),
	};
	try {
		const required = resolveMcpToolRequiredScopes(
			tool,
			resolveMcpToolNamespace(
				tool,
				mcpConfig?.codeModeNamespaces as Record<string, string> | undefined,
			),
			mcpConfig,
			{ fallbackOnAuthenticatedAuthMode: true, toolCall: { arguments: args } },
		);
		const endpoint = readToolConfigExtension(config, "endpoint");
		const reviewed =
			transport === "rpc" && typeof endpoint === "string"
				? CONTRACT_MCP_ROUTES.get(endpoint)?.approvedMachineScopes
				: undefined;
		if (reviewed) {
			// A receipt is bound to the exact tool and arguments. Only the API
			// authority for that request crosses the binding.
			if (required.length === 0) return [];
			if (
				endpoint === "osWorkspaces/workspaces/previewArchivedCleanup" &&
				Array.isArray(args.kinds) &&
				args.kinds.includes("conversations")
			)
				return [...reviewed, "tedis:write"];
			return [...reviewed];
		}
		const machine = delegatedMachineScopes(required);
		// The skill runner still uses AUTHZ.tedisWrite. Translate only this
		// approved dispatch, rather than granting tedi management to skills.write.
		if (
			transport === "rpc" &&
			endpoint === "skills/runWorkflow" &&
			required.includes("mcp:skills.write")
		)
			machine.push("tedis:write");
		return [...new Set([...required, ...machine])];
	} catch {
		// No resolvable mapping: delegate nothing, so apps/api refuses the call.
		return [];
	}
}

/**
 * Does the endpoint template spend `field` as a path placeholder
 * (`:field`, `{field}`, `{+field}`)? `materializeRestRoute()` consumes such
 * params into the route, so they never travel as body/query keys and the
 * schema-acceptance guard must not block their injection.
 */
export function endpointConsumesPathParam(
	endpoint: string,
	field: string,
): boolean {
	return new RegExp(`(?:\\{\\+?${field}\\}|:${field}(?!\\w))`).test(endpoint);
}

export function isPublicRpcToolExecution(
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
): boolean {
	const aggregateConfig = {
		_sourceAuthRequired: readToolConfigExtension(config, "_sourceAuthRequired"),
		_sourceVisibility: readToolConfigExtension(config, "_sourceVisibility"),
	};
	if (
		aggregateConfig._sourceAuthRequired === false &&
		aggregateConfig._sourceVisibility === "public"
	) {
		return true;
	}

	const mcpConfig = ctx.appMetadata?.mcpConfig as
		| Record<string, unknown>
		| undefined;
	if (mcpConfig?.authMode === "public") return true;

	const toolScopes = mcpConfig?.toolScopes as
		| Record<string, string[]>
		| undefined;
	const configuredScopes = toolScopes?.[ctx.toolId];
	return Array.isArray(configuredScopes) && configuredScopes.length === 0;
}
