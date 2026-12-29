import type { CallerIdentity } from "./caller-identity";
import { GMAIL_PRIVATE_READ_ENDPOINT } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { getApiClient } from "../lib/api-client";
import { createMcpLogger } from "../log";
import { CONNECT_PAYMENT_DENIED } from "./connect-payment-policy";
import { resolveMultiOrgToolTarget } from "./multi-org-tool-target";
import { isToolDeniedForConnection } from "./no-funds-policy";
import type { OwnerHostSession } from "./owner-host-session";
import type { AppTool, ServerContext } from "./server-context";

const log = createMcpLogger("mcp.tool_execution");

export function loadExecutionTool(agent: ServerContext, tool: AppTool) {
	if (!agent.loadDiscoveryTool) {
		log.error("Discovery schema loader is unavailable", {
			event: "tool_execution.discovery_loader_unavailable",
			appId: agent.appId,
			toolName: tool.toolId,
			traceId: agent.traceId,
		});
		throw new Error("This tool's schema could not be loaded; retry the call.");
	}
	return agent.loadDiscoveryTool(tool);
}

export function prepareToolExecution(
	agent: ServerContext,
	tool: AppTool,
	args: Record<string, unknown>,
	options: {
		ownerHostSession?: OwnerHostSession;
		homeApprovedCall?: boolean;
		verifiedHomeAgentPrincipalId?: string;
		verifiedHomeConnection?: CallerIdentity["verifiedHomeConnection"];
		verifiedOwnerToolUserId?: string;
		verifiedOwnerToolAgent?: CallerIdentity;
	},
) {
	if (options.ownerHostSession && agent.callerIdentity) {
		const session = options.ownerHostSession;
		agent = {
			...agent,
			callerIdentity: {
				...agent.callerIdentity,
				ownerHostSessionId: session.sessionId,
				ownerHostPrincipalId: session.principalId,
				ownerHostHarness: session.harness,
				ownerHostModel: session.model,
			},
		};
	}
	if (options.verifiedOwnerToolAgent) {
		// The exact receipt authorizes dispatch; the RPC still runs with the
		// requesting agent's own scopes, never with the kernel's user or tedi.
		agent = {
			...agent,
			callerIdentity: options.verifiedOwnerToolAgent,
			bearerToken: undefined,
		};
	} else if (options.homeApprovedCall && agent.callerIdentity) {
		agent = {
			...agent,
			callerIdentity: {
				...agent.callerIdentity,
				homeApprovedCall: true,
				verifiedHomeConnection: options.verifiedHomeConnection,
				approvedHomeAgentPrincipalId: options.verifiedHomeAgentPrincipalId,
				approvedToolUserId: options.verifiedOwnerToolUserId,
			},
		};
	}
	if (
		agent.callerIdentity?.ownerHostSessionId &&
		typeof args._tedixAccount === "string" &&
		tool.config?.mcpServerUrl === GMAIL_PRIVATE_READ_ENDPOINT
	)
		tool = { ...tool, sensitiveData: true };
	if (isToolDeniedForConnection(agent, tool)) {
		throw new Error(CONNECT_PAYMENT_DENIED);
	}
	const toolTypeId = tool.toolTypeId;
	const toolConfig = tool.config;
	const selected = resolveMultiOrgToolTarget(agent, tool);
	if (selected && agent.callerIdentity) {
		agent = {
			...agent,
			app: { ...agent.app, organizationId: selected.organizationId },
			callerIdentity: {
				...agent.callerIdentity,
				organizationId: selected.organizationId,
				// A hosting-org tedi cannot select target-org credentials.
				tediId: undefined,
			},
			apiClient: getApiClient({
				serviceFetch: agent.env.API_SERVICE,
				orgId: selected.organizationId,
			}),
		};
	}

	if (!toolTypeId) {
		log.error("Tool has no toolTypeId, so no ToolHandler can run it", {
			event: "tool_execution.no_handler",
			appId: agent.appId,
			toolName: tool.toolId,
			traceId: agent.traceId,
		});
		throw new Error(
			`Tool "${tool.toolId}" is misconfigured and cannot run; ask the app owner to fix its configuration.`,
		);
	}
	return { agent, tool, toolConfig };
}
