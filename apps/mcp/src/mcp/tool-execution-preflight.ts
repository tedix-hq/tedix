import { tracing } from "@tedix/worker-kit/tracing";
import { runWithTelemetrySpan } from "@tedix/worker-kit/telemetry";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { ToolExecutionContext } from "./handler-types";
import { checkSecretEgress } from "./handler-egress";
import { parseConnectedCollectionRead } from "@tedix/mcp-shared/read-observation-receipt";
import type { AppTool, ServerContext } from "./server-context";
import type { OpenAiWidgetMeta } from "./types";
import { isRecord } from "@tedix/api-contract/utils/is-record";

export async function preflightSecretEgress(
	agent: ServerContext,
	tool: AppTool,
	args: Record<string, unknown>,
	returnedValues?: ReadonlySet<string>,
) {
	const context: Pick<
		ToolExecutionContext<ToolConfig>,
		| "apiClient"
		| "app"
		| "config"
		| "publicEgress"
		| "secretEgressDecision"
		| "toolInputSchema"
		| "env"
		| "callerIdentity"
	> = {
		apiClient: agent.apiClient,
		env: agent.env,
		callerIdentity: agent.callerIdentity,
		app: agent.app,
		config: (tool.config ?? {}) as unknown as ToolConfig,
		publicEgress: tool.publicEgress === true,
		toolInputSchema: tool.inputSchema,
	};
	const denial = await checkSecretEgress(args, context, returnedValues);
	if (!denial) return { denial: null, decision: context.secretEgressDecision };
	const data = isRecord(denial.data) ? denial.data : {};
	const error =
		typeof data.error === "string" ? data.error : "Secret egress denied";
	return {
		decision: context.secretEgressDecision,
		denial: {
			content: [{ type: "text" as const, text: error }],
			structuredContent: denial.data,
			isError: true as const,
			_meta: {
				...(context.secretEgressDecision
					? { "com.tedix/security": context.secretEgressDecision }
					: {}),
				"tedix/error": {
					code: typeof data.code === "string" ? data.code : undefined,
					status: denial.status,
					retryable: data.retryable === false ? false : undefined,
				},
			} as OpenAiWidgetMeta,
		},
	};
}

export function connectedCollectionRead(agent: ServerContext, tool: AppTool) {
	const config = tool.config;
	if (!config) return null;
	const auth = isRecord(config.auth) ? config.auth : null;
	const connectionProviderId =
		typeof config._aggregateConnectionProviderId === "string"
			? config._aggregateConnectionProviderId
			: auth?.type === "connection" && typeof auth.connectionId === "string"
				? auth.connectionId
				: null;
	if (!connectionProviderId) return null;
	const annotations = resolveToolAnnotations({
		annotations: tool.annotations,
		writeCapability: tool.writeCapability ?? null,
		meta: tool.meta,
	});
	if (annotations?.readOnlyHint !== true) return null;
	const source = {
		appId:
			typeof config._sourceAppId === "string"
				? config._sourceAppId
				: agent.appId,
		appSlug:
			typeof config._sourceAppSlug === "string"
				? config._sourceAppSlug
				: agent.appSlug,
		toolName: tool.toolId,
		connectionProviderId,
	};
	const base = {
		version: 1,
		kind: "connected_collection_read",
		source,
		observedAt: new Date().toISOString(),
	};
	// Only D1 app-tool configuration may name a collection. Missing or invalid
	// declarations stay explicit unknowns; a tool name is not a resource type.
	return (
		parseConnectedCollectionRead({
			...base,
			collection: config.readCollection,
		}) ?? parseConnectedCollectionRead({ ...base, collection: null })
	);
}

export function buildWidgetUiMeta(
	agent: ServerContext,
	resourceUri: string,
): Record<string, unknown> {
	const app = {
		id: agent.appId,
		slug: agent.appSlug,
		name: agent.app?.name ?? agent.appSlug,
		...(agent.app?.logoUrl ? { logoUrl: agent.app.logoUrl } : {}),
	};

	return {
		resourceUri,
		app,
	};
}

export async function traceToolExecution<T>(
	agent: ServerContext,
	tool: AppTool,
	executionId: string | undefined,
	run: () => Promise<T>,
): Promise<T> {
	// Workers custom spans are beta: diagnostic timing only, never an SLO
	// gate or proof artifact. Tool identity is enough; arguments and results
	// may contain tenant data and must stay out of span attributes.
	return runWithTelemetrySpan(
		(callback) => tracing.enterSpan("tedix.mcp.tool_call", callback),
		async (span) => {
			span.setAttribute("tedix.trace_id", agent.traceId);
			span.setAttribute("tedix.app_id", agent.appId);
			span.setAttribute("tedix.tool_id", tool.toolId);
			if (executionId) span.setAttribute("tedix.execution_id", executionId);
			return run();
		},
	);
}
