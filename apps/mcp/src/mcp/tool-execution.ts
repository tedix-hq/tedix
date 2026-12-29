import type { CallerIdentity } from "./caller-identity";
import type { ExpectedPolicyCredential } from "./tenant-policy-credential";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { AdapterScope } from "@tedix/api-contract/schemas/tool-adapter-scope";
import type { ResultStrategy } from "@tedix/api-contract/schemas/tool-result-strategy";
import { isDiscoveryShardTool } from "../aggregate-discovery-shard-build";
import { countToolCall } from "../tool-call-counts";
import type {
	ToolExecutionContext,
	ToolGatewayRouteState,
} from "./handler-types";
import type { OwnerHostSession } from "./owner-host-session";
import type { AppTool, ServerContext } from "./server-context";
import { executeWithHandler } from "./tool-execution-handler";
import {
	loadExecutionTool,
	prepareToolExecution,
} from "./tool-execution-policy";
import { traceToolExecution } from "./tool-execution-preflight";
import { recordCodeModeToolCall } from "./tool-execution-telemetry";
import type { OpenAiWidgetMeta } from "./types";

export async function executeTool(
	agent: ServerContext,
	tool: AppTool,
	args: Record<string, unknown>,
	options: {
		adapterScope: AdapterScope;
		resultStrategy: ResultStrategy;
		signal?: AbortSignal;
		executionId?: string;
		clientSupportsTasks?: boolean;
		/** Verified owner-host Agent-Session for this Code Mode execution. */
		ownerHostSession?: OwnerHostSession;
		/** The Home approval receipt for this exact call was verified. */
		homeApprovedCall?: boolean;
		verifiedHomeAgentPrincipalId?: string;
		verifiedHomeConnection?: CallerIdentity["verifiedHomeConnection"];
		verifiedOwnerToolUserId?: string;
		verifiedOwnerToolAgent?: CallerIdentity;
		/** Only from a verified server-side policy decision. */
		expectedPolicyCredential?: ExpectedPolicyCredential;
		expectedPolicyProbe?: ToolExecutionContext<ToolConfig>["expectedPolicyProbe"];
		expectedNativePolicyRevalidate?: () => Promise<boolean>;
		secretEgressDecision?: Record<string, string>;
		/** Per-call org tool-gateway pin shared with the change ledger. */
		toolGateway?: ToolGatewayRouteState;
	},
): Promise<{
	content: Array<{ type: "text"; text: string }>;
	structuredContent: unknown;
	_meta: OpenAiWidgetMeta;
	/** MCP convention — set on handler-thrown errors and upstream status >= 400. */
	isError?: boolean;
}> {
	options.signal?.throwIfAborted();
	const executionId = options.executionId || undefined;
	// Protocol calls are counted by the registration wrapper; inner calls bypass it.
	if (executionId) countToolCall(agent.env, agent.ctx, tool.toolId);
	if (isDiscoveryShardTool(tool.config))
		tool = await loadExecutionTool(agent, tool);
	const prepared = prepareToolExecution(agent, tool, args, options);
	const run = () =>
		traceToolExecution(prepared.agent, prepared.tool, executionId, () =>
			executeWithHandler(
				executeTool,
				prepared.agent,
				prepared.tool,
				(prepared.toolConfig ?? {}) as unknown as ToolConfig,
				args,
				executionId,
				options.clientSupportsTasks && !options.verifiedOwnerToolAgent,
				options.expectedPolicyCredential,
				options.expectedPolicyProbe,
				options.expectedNativePolicyRevalidate,
				options.secretEgressDecision,
				options.toolGateway,
				options.signal,
			),
		);

	// Protocol telemetry belongs to wrapToolCallTelemetry; only inner calls are recorded here.
	return executionId
		? recordCodeModeToolCall(
				prepared.agent,
				prepared.tool,
				args,
				executionId,
				run,
			)
		: run();
}
