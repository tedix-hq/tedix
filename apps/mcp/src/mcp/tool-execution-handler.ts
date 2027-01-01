import { readTurnContext, readWorkBoundary } from "./hook-context-projection";
import {
	cmsDraftPreviewSite,
	privateDraftPreviewSite,
	withholdDraftPreview,
} from "./cms-draft-preview";
import { verifiedPersonalAgent } from "@tedix/api-contract/utils/personal-agent-attribution";
import {
	HookTurnContextInputSchema,
	HookWorkBoundaryInputSchema,
} from "@tedix/api-contract/schemas/hook-context";
import { requestPhaseTimings } from "./phase-timings";
import { readResponseFields, ResponseSelectionError } from "./field-selection";
import { readDetail, compactReadFields, readProjection } from "./read-detail";
import type { ExpectedPolicyCredential } from "./tenant-policy-credential";
import { hasNoFundsRestriction } from "./no-funds-policy";
import { sanitizeToolName } from "@cloudflare/codemode";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import type { ToolGatewayRouteState } from "./handler-types";
import {
	contentFreeMcpException,
	createMcpLogger,
	mcpFailureClass,
} from "../log";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { parseAdapterScope } from "@tedix/api-contract/schemas/tool-adapter-scope";
import type { ResultStrategy } from "@tedix/api-contract/schemas/tool-result-strategy";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { assertCodeModeInnerToolAuthorized } from "./codemode-auth";
import type { ToolExecutionContext } from "./handler-types";
import {
	isUntrustedTransport,
	resolveToolTrustLabel,
	sanitizeUntrustedText,
	TOOL_TRUST_META_KEY,
} from "@tedix/mcp-shared/content-sanitize";
import { personalDataRedactionEnabled } from "./personal-data-redaction";
import type { AppTool, ServerContext } from "./server-context";
import type { OpenAiWidgetMeta } from "./types";
import { normalizeOpenApiExternalArgs } from "./utils/openapi-args";
import { getWidgetVersion } from "./utils/widget-resource";
import { resolveToolWidgetRoute } from "./utils/render-widget";
import { ToolOutputSchemaMismatchError } from "./utils/schema";
import { buildWidgetUiMeta } from "./tool-execution-preflight";
import { deferToolIfEligible } from "./tool-deferral";
import { startToolOutputTiming } from "./tool-output-timing";
import {
	maskResultText,
	personalDataRedactionMeta,
} from "./tool-result-masking";
import {
	shapeToolResult,
	type ExecuteToolReadback,
} from "./tool-result-shaping";
import { PLATFORM_CHECK_TOOL } from "@tedix/api-contract/schemas/platform-check-verification";

const log = createMcpLogger("mcp.tool_execution");

/**
 * Execute a tool using the ToolHandler registry.
 *
 * ── PLANNED MIGRATION: structuredContent → _meta split ──
 *
 * Currently, `structuredContent` carries all data — both model-relevant
 * summaries and heavy widget-rendering payloads (items array, pagination,
 * listingGroups, raw adapter data). This means the model context window
 * receives large item arrays it doesn't need.
 *
 * Target state:
 *   structuredContent: {
 *     query, totalResults, summary, sources (top 5), appCapabilities
 *   }
 *   _meta: {
 *     items, pagination, query, batchMode, listingGroups, layoutSpec,
 *     ...all fields the widget needs for rendering
 *   }
 *
 * Widget-side impact:
 *   - Widgets currently read from `toolInfo.output` (maps to structuredContent)
 *   - After migration, widgets must also read from `toolInfo.responseMetadata`
 *     (maps to _meta) for heavy data (items, pagination, etc.)
 *   - Both `toolInfo.output` and `toolInfo.responseMetadata` must be populated
 *     during the transition so existing widgets don't break
 *
 * Coordination required:
 *   - packages/widget-ui hooks (useWidgetProps, useWidgetState) must be
 *     updated to merge data from both sources
 *   - apps/mcp-ui pages that destructure from toolInfo.output need updating
 *   - This change should be done atomically with the widget-side changes
 *
 * See: MCP Apps extension standard for _meta usage guidance.
 * ────────────────────────────────────────────────────────────
 */
export async function executeWithHandler(
	executeTool: ExecuteToolReadback,
	agent: ServerContext,
	tool: AppTool,
	toolConfig: ToolConfig,
	args: Record<string, unknown>,
	executionId?: string,
	clientSupportsTasks?: boolean,
	expectedPolicyCredential?: ExpectedPolicyCredential,
	expectedPolicyProbe?: ToolExecutionContext<ToolConfig>["expectedPolicyProbe"],
	expectedNativePolicyRevalidate?: () => Promise<boolean>,
	secretEgressDecision?: Record<string, string>,
	toolGateway?: ToolGatewayRouteState,
	signal?: AbortSignal,
): Promise<{
	content: Array<{ type: "text"; text: string }>;
	structuredContent: unknown;
	_meta: OpenAiWidgetMeta;
	tokensUsed?: number;
	/** MCP convention — set on handler-thrown errors and upstream status >= 400. */
	isError?: boolean;
}> {
	signal?.throwIfAborted();
	// Every result carries the gateway's trust label: integrity follows the
	// app's transport (external and upstream-MCP results are third-party
	// content), confidentiality follows the row's sensitiveData declaration.
	const trustLabel = resolveToolTrustLabel({
		transport: toolConfig.transport,
		sensitiveData: tool.sensitiveData,
	});
	const { genericTaskOrgId, taskResult } = deferToolIfEligible(
		agent,
		tool,
		toolConfig,
		args,
		trustLabel,
		executionId,
		clientSupportsTasks,
		expectedPolicyCredential,
		expectedPolicyProbe,
		expectedNativePolicyRevalidate,
	);
	if (taskResult) {
		const deferred = await taskResult;
		if (deferred) return deferred;
	}

	const widgetVersion = getWidgetVersion(agent.env);
	// All tool types route to the unified ToolHandler (transport dispatch inside execute())

	const handler = agent.toolHandler;

	const adapterScope = parseAdapterScope(tool.adapterScope);
	const resultStrategy = tool.resultStrategy as
		| "merge"
		| "first_success"
		| "parallel_all"
		| undefined;
	const annotations = resolveToolAnnotations(tool);
	const { lap: saveLap, finish: finishTiming } = startToolOutputTiming(
		tool.toolId,
		toolConfig,
		agent.traceId,
	);

	const ctx: ToolExecutionContext<ToolConfig> = {
		signal,
		verifiedPoppyAppId: verifiedPersonalAgent(agent.personalAgentSession)
			? agent.appId
			: undefined,
		apiClient: agent.apiClient,
		publicEgress: tool.publicEgress === true,
		expectedPolicyCredential,
		expectedPolicyProbe,
		expectedNativePolicyRevalidate,
		secretEgressDecision,
		toolGateway,
		noFunds: hasNoFundsRestriction(agent),
		appId: agent.appId,
		app: agent.app,
		appCapabilities: agent.appCapabilities,
		env: agent.env,
		config: toolConfig,
		catalogTransport: agent.catalogTransport,
		onServerTiming: (value) => requestPhaseTimings(agent.ctx).recordApi(value),
		toolId: tool.toolId,
		callable: `${resolveMcpToolNamespace(tool, agent.appMetadata?.mcpConfig?.codeModeNamespaces as Record<string, string> | undefined)}.${sanitizeToolName(tool.toolId.includes("__") ? tool.toolId.split("__").slice(1).join("__") : tool.toolId)}`,
		toolInputSchema: tool.inputSchema,
		readOnlyHint: annotations?.readOnlyHint === true,
		idempotentHint: annotations?.idempotentHint === true,
		requestId: crypto.randomUUID(),
		traceId: agent.traceId,
		tracestate: agent.tracestate,
		requestMeta: agent.requestMeta,
		executionId,
		adapterScope,
		resultStrategy,
		appMetadata: agent.appMetadata as Record<string, unknown> | null,
		callerIdentity: agent.callerIdentity,
		operationIdempotencyKey: agent.operationIdempotencyKey,
		bearerToken: agent.bearerToken,
		clientSupportsTasks,
		onStage: saveLap,
	};

	// Per-organization personal-data masking for tools declared sensitive_data.
	// Resolved before the provider call so a thrown provider error (which often
	// quotes the person) is masked in the catch block too.
	let personalDataRedacted = false;
	try {
		const { effectiveArgs, responseFields, tediPolicy } =
			prepareHandlerArguments(agent, tool, toolConfig, args, executionId);
		personalDataRedacted =
			tool.sensitiveData === true &&
			(await personalDataRedactionEnabled(agent));
		saveLap("redactionMs");
		const answered = await dispatchTool(
			agent,
			tool,
			handler,
			ctx,
			effectiveArgs,
			executeTool,
		);
		const previewSite = privateDraftPreviewSite(
			agent.env,
			toolConfig,
			agent.callerIdentity,
			agent.requestMeta,
		);
		const result = previewSite
			? withholdDraftPreview(answered, previewSite)
			: answered;
		if (
			result.status === 200 &&
			tool.id === `home:${PLATFORM_CHECK_TOOL.name}` &&
			toolConfig.transport === "rpc" &&
			toolConfig.endpoint === PLATFORM_CHECK_TOOL.endpoint
		) {
			const { projectPlatformCheckFixture } =
				await import("./platform-check-verification");
			result.data = await projectPlatformCheckFixture(agent, result.data);
		}
		saveLap("upstreamMs");
		return await shapeToolResult({
			agent,
			tool,
			handler,
			ctx,
			args,
			result,
			trustLabel,
			tediPolicy,
			personalDataRedacted,
			responseFields,
			genericTaskOrgId,
			widgetVersion,
			finishTiming,
			saveLap,
			executeTool,
		});
	} catch (error) {
		return shapeToolError(
			agent,
			tool,
			toolConfig,
			widgetVersion,
			trustLabel,
			personalDataRedacted,
			error,
		);
	}
}

function prepareHandlerArguments(
	agent: ServerContext,
	tool: AppTool,
	toolConfig: ToolConfig,
	args: Record<string, unknown>,
	executionId?: string,
) {
	// Tedi enrichment policy
	const mcpConfig = agent.appMetadata?.mcpConfig as
		| Record<string, unknown>
		| undefined;
	const tediPolicy =
		toolConfig.transport === "catalog" ||
		cmsDraftPreviewSite(agent.env, toolConfig)
			? undefined
			: (mcpConfig?.tediPolicy as
					| {
							enabled?: boolean;
							tediId?: string;
							allowedTools?: string[];
							blockedTools?: string[];
							maxTokens?: number;
							timeoutMs?: number;
					  }
					| undefined);

	let effectiveArgs = { ...args };
	if (toolConfig.transport === "external" && tool.schemaSource === "openapi") {
		effectiveArgs = normalizeOpenApiExternalArgs(
			effectiveArgs,
			tool.inputSchema,
		);
	}

	const projection = readProjection(tool);
	const detail = projection ? readDetail(effectiveArgs.detail) : undefined;
	if (projection) delete effectiveArgs.detail;
	// Released CLI operator views and the SessionStart hook consume full records.
	const cliFullRead =
		agent.callerIdentity?.cliVersion &&
		((!executionId &&
			!(
				toolConfig.endpoint === "dispatcherHealth/list" &&
				agent.callerIdentity.clientComponent === "dispatcher"
			)) ||
			toolConfig.endpoint === "osWorkspaces/outputs/get" ||
			(toolConfig.endpoint === "hooks/readWorkBoundary" &&
				agent.callerIdentity.clientComponent === "hook:session-start"));
	// Embedded clients consume existing API shapes.
	const embeddedFullRead =
		(toolConfig.endpoint === "workItems/list" ||
			toolConfig.endpoint === "osWorkspaces/outputs/get") &&
		typeof agent.requestMeta?.["tedix/embedded-session"] === "string";
	const responseFields =
		readResponseFields(effectiveArgs, projection !== undefined) ??
		(detail === "full" ||
		(detail === undefined && (cliFullRead || embeddedFullRead))
			? undefined
			: projection &&
				compactReadFields(projection, toolConfig.endpoint, effectiveArgs));
	return { effectiveArgs, responseFields, tediPolicy };
}

function dispatchTool(
	agent: ServerContext,
	tool: AppTool,
	handler: ServerContext["toolHandler"],
	ctx: ToolExecutionContext<ToolConfig>,
	effectiveArgs: Record<string, unknown>,
	executeTool: ExecuteToolReadback,
) {
	const { config: toolConfig, signal, executionId } = ctx;
	const hookProjection =
		toolConfig.transport === "projection" &&
		(tool.meta as { source?: string } | null)?.source === "homeSurface" &&
		((tool.id === "home:read_turn_context" &&
			toolConfig.endpoint === "hooks/readTurnContext") ||
			(tool.id === "home:read_work_boundary" &&
				toolConfig.endpoint === "hooks/readWorkBoundary"));
	const readHookSource = async (
		callable: string,
		input: Record<string, unknown>,
	) => {
		const [namespace, name] = callable.split(".");
		const namespaces = agent.appMetadata?.mcpConfig?.codeModeNamespaces as
			| Record<string, string>
			| undefined;
		const readers = [...agent.loadedTools.entries()].filter(
			([toolId, candidate]) => {
				const rawName = toolId.includes("__")
					? toolId.split("__").slice(1).join("__")
					: toolId;
				return (
					resolveMcpToolNamespace(candidate, namespaces) === namespace &&
					sanitizeToolName(rawName) === name
				);
			},
		);
		const reader = readers.length === 1 ? readers[0]![1] : undefined;
		if (!reader || reader.annotations?.readOnlyHint !== true)
			throw new Error("Hook source unavailable");
		assertCodeModeInnerToolAuthorized(agent, reader, namespace!, input);
		const args = readProjection(reader) ? { ...input, detail: "full" } : input;
		const result = await executeTool(agent, reader, args, {
			signal,
			adapterScope: parseAdapterScope(reader.adapterScope),
			resultStrategy:
				(reader.resultStrategy as ResultStrategy | null) ?? "first_success",
			executionId,
		});
		if (result.isError) throw new Error("Hook source unavailable");
		return result.structuredContent;
	};
	if (hookProjection)
		ctx.projectionTransport = async (config, input) =>
			config.endpoint === "hooks/readTurnContext"
				? readTurnContext(
						HookTurnContextInputSchema.parse(input),
						readHookSource,
					)
				: readWorkBoundary(
						HookWorkBoundaryInputSchema.parse(input),
						readHookSource,
					);
	return handler.execute(effectiveArgs, ctx);
}

function shapeToolError(
	agent: ServerContext,
	tool: AppTool,
	toolConfig: ToolConfig,
	widgetVersion: string,
	trustLabel: ReturnType<typeof resolveToolTrustLabel>,
	personalDataRedacted: boolean,
	error: unknown,
) {
	const invalidSelection = error instanceof ResponseSelectionError;
	const outputMismatch = error instanceof ToolOutputSchemaMismatchError;
	const errorDetail = invalidSelection
		? { code: "INVALID_RESPONSE_SELECTION", status: 400, retryable: false }
		: outputMismatch
			? { code: "OUTPUT_SCHEMA_MISMATCH", status: 502, retryable: false }
			: undefined;
	log.error("Tool handler execution failed", {
		event: "tool_execution.handler_failed",
		appId: agent.appId,
		toolName: tool.toolId,
		traceId: agent.traceId,
		outcome: invalidSelection
			? "invalid"
			: outputMismatch
				? "misconfigured"
				: "unavailable",
		...(errorDetail
			? { reason: errorDetail.code, status: errorDetail.status }
			: {}),
		...(outputMismatch
			? {
					schemaPath: error.failure.path,
					schemaKeyword: error.failure.keyword,
				}
			: {}),
		...mcpFailureClass(error),
		error: contentFreeMcpException(error),
	});

	const outputTemplate =
		agent.toolOutputTemplates.get(tool.toolId) ??
		(tool.outputTemplate
			? `${tool.outputTemplate}?v=${widgetVersion}`
			: undefined);
	const resolvedWidgetRoute = resolveToolWidgetRoute(tool);
	const errorWidgetRoute = (
		resolvedWidgetRoute ??
		tool.widgetRoute ??
		tool.toolId
	).replace(/^\//, "");
	const mcpAppResourceUri = `ui://widgets/mcp-app/${agent.appSlug}/${errorWidgetRoute}.html`;

	const message = error instanceof Error ? error.message : "Unknown error";
	const cleanMessage = isUntrustedTransport(toolConfig.transport)
		? sanitizeUntrustedText(message)
		: message;
	// Provider errors often quote the person ("contact jane@example.com
	// already exists"); this text reaches the model, Code Mode failures,
	// receipts and telemetry.
	const safeMessage = maskResultText(cleanMessage, personalDataRedacted);
	return {
		content: [{ type: "text" as const, text: `Error: ${safeMessage}` }],
		structuredContent: { error: safeMessage },
		// MCP convention: surfaces handler failures so the telemetry
		// middleware can log success: false, and clients can branch on
		// the failure shape. Without this flag, exceptions caught here
		// look like normal returns to anything downstream.
		isError: true,
		_meta: {
			...(errorDetail ? { "tedix/error": errorDetail } : {}),
			[TOOL_TRUST_META_KEY]: trustLabel,
			...personalDataRedactionMeta(personalDataRedacted),
			"openai/outputTemplate": outputTemplate,
			"openai/widgetAccessible": tool.widgetAccessible ?? true,
			"openai/toolInvocation/invoking": `Processing ${tool.title}...`,
			"openai/toolInvocation/invoked": "Failed",
			ui: buildWidgetUiMeta(agent, mcpAppResourceUri),
		},
	};
}
