import { GMAIL_PRIVATE_READ_ENDPOINT } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { countToolCall } from "../tool-call-counts";
import type { OwnerHostSession } from "./owner-host-session";
import { isDiscoveryShardTool } from "../aggregate-discovery-shard-build";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import { isToolDeniedForConnection } from "./no-funds-policy";
import { CONNECT_PAYMENT_DENIED } from "./connect-payment-policy";
import { resolveMultiOrgToolTarget } from "./multi-org-tool-target";
import type { ToolGatewayRouteState } from "./handler-types";
import { getApiClient } from "../lib/api-client";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { AdapterScope } from "@tedix/api-contract/schemas/tool-adapter-scope";
import type { ResultStrategy } from "@tedix/api-contract/schemas/tool-result-strategy";
import type { ToolExecutionContext } from "./handler-types";
import { redactPersonalDataValue } from "@tedix/mcp-shared/personal-data-redact";
import { personalDataRedactionEnabled } from "./personal-data-redaction";
import type { AppTool, ServerContext } from "./server-context";
import type { OpenAiWidgetMeta } from "./types";
import {
	buildCallerTelemetryFields,
	emitMcpAuditEvent,
	getJsonSize,
	type McpEvent,
	normalizeMcpErrorCode,
	trackMcpEvent,
	truncateErrorMessage,
} from "./utils/analytics";
import {
	capturePayloadRecord,
	payloadCaptureActive,
	redactAndTruncate,
} from "./utils/payload-capture";
import { executeWithHandler } from "./tool-execution-handler";
import { traceToolExecution } from "./tool-execution-preflight";
import { readFieldSelectionMetrics } from "./field-selection";
import { toolRiskAuditMetadata } from "./tool-risk-policy";
import { createMcpLogger } from "../log";

const log = createMcpLogger("mcp.tool_execution");

/**
 * Tool Execution Module
 *
 * Handles executing tools through the handler pipeline. Builds widget
 * metadata.
 *
 * Telemetry layering:
 * - Standard `tools/call` dispatch is wrapped by wrapToolCallTelemetry
 *   (`apps/mcp/src/mcp/middleware/telemetry.ts`) at registration time —
 *   fires once per protocol tool call. executeTool does not emit in that
 *   path.
 * - Code Mode inner sandbox calls reach executeTool via Workers RPC, not
 *   through the SDK protocol layer, so middleware never sees them. When
 *   `options.executionId` is set (only codemode.ts sets it), we emit a
 *   per-inner-call `tool_call` event keyed by `executionId` so observability
 *   drilldown can JOIN code_exec ↔ inner tool_calls.
 *
 * The gate is `options.executionId` — non-Code-Mode callers never set it,
 * so middleware remains the only emitter for them.
 *
 * @module @tedix/mcp/mcp/tool-execution
 */

function getReceiptOrigin(env: ServerContext["env"]): string {
	return `https://os.${platformDomain(env)}`;
}

/**
 * Execute a tool using the handler registry.
 *
 * When a tool has a toolTypeId, we use the corresponding ToolHandler.
 * For non-Code-Mode dispatch, errors propagate to the wrapToolCallTelemetry
 * wrapper which records the failed event. For Code Mode inner calls
 * (executionId set), we emit success/failure events here keyed by the
 * code_exec parent's executionId.
 */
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
		verifiedOwnerToolUserId?: string;
		/** Only from a verified server-side policy decision. */
		expectedPolicyCredential?: SelectedConnectionCredential;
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
	// Protocol calls are counted by the registration wrapper; inner calls bypass it.
	if (options.executionId) countToolCall(agent.env, agent.ctx, tool.toolId);
	if (isDiscoveryShardTool(tool.config)) {
		if (!agent.loadDiscoveryTool) {
			log.error("Discovery schema loader is unavailable", {
				event: "tool_execution.discovery_loader_unavailable",
				appId: agent.appId,
				toolName: tool.toolId,
				traceId: agent.traceId,
			});
			throw new Error(
				"This tool's schema could not be loaded; retry the call.",
			);
		}
		tool = await agent.loadDiscoveryTool(tool);
	}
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
	if (options.homeApprovedCall && agent.callerIdentity) {
		agent = {
			...agent,
			callerIdentity: {
				...agent.callerIdentity,
				homeApprovedCall: true,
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

	// Code Mode inner-call telemetry — see module docstring. The middleware
	// owns non-Code-Mode telemetry and never sees inner sandbox dispatches.
	if (!options.executionId) {
		return traceToolExecution(agent, tool, undefined, () =>
			executeWithHandler(
				executeTool,
				getReceiptOrigin,
				agent,
				tool,
				(toolConfig ?? {}) as unknown as ToolConfig,
				args,
				undefined,
				options.clientSupportsTasks,
				options.expectedPolicyCredential,
				options.expectedPolicyProbe,
				options.expectedNativePolicyRevalidate,
				options.secretEgressDecision,
				options.toolGateway,
				options.signal,
			),
		);
	}

	const startTime = Date.now();
	const callerFields = buildCallerTelemetryFields(
		agent.callerIdentity,
		agent.personalAgentSession,
	);
	const baseEvent: Partial<McpEvent> = {
		timestamp: new Date().toISOString(),
		eventType: "tool_call",
		appId: agent.appId,
		appSlug: agent.appSlug,
		organizationId: agent.app?.organizationId,
		toolName: tool.toolId,
		toolInputSize: getJsonSize(args),
		...callerFields,
		traceId: agent.traceId,
		executionId: options.executionId,
		metadata: {
			...callerFields.metadata,
			...toolRiskAuditMetadata(tool),
		},
	};
	const waitUntil = agent.ctx.waitUntil.bind(agent.ctx);
	const capturePayloads = (
		agent.appMetadata?.mcpConfig as
			| { capturePayloads?: boolean }
			| null
			| undefined
	)?.capturePayloads;

	try {
		const result = await traceToolExecution(
			agent,
			tool,
			options.executionId,
			() =>
				executeWithHandler(
					executeTool,
					getReceiptOrigin,
					agent,
					tool,
					(toolConfig ?? {}) as unknown as ToolConfig,
					args,
					options.executionId,
					options.clientSupportsTasks,
					options.expectedPolicyCredential,
					options.expectedPolicyProbe,
					options.expectedNativePolicyRevalidate,
					options.secretEgressDecision,
					options.toolGateway,
					options.signal,
				),
		);
		const errorMessage = result.isError
			? truncateErrorMessage(
					result.content.find((content) => content.type === "text")?.text ??
						"Tool returned isError without text content",
				)
			: undefined;
		const securityMeta = result._meta?.["com.tedix/security"];
		const security =
			typeof securityMeta === "object" && securityMeta !== null
				? (securityMeta as Record<string, string | number | boolean>)
				: null;
		const toolError = result._meta?.["tedix/error"];
		const toolErrorCode =
			typeof toolError === "object" && toolError !== null
				? (toolError as { code?: unknown }).code
				: undefined;
		const resultErrorCode =
			typeof security?.denialReason === "string"
				? security.denialReason
				: typeof toolErrorCode === "string"
					? toolErrorCode
					: undefined;
		const event: McpEvent = {
			...baseEvent,
			success: !result.isError,
			durationMs: Date.now() - startTime,
			toolOutputSize: getJsonSize(result),
			...readFieldSelectionMetrics(result),
			...(typeof result.tokensUsed === "number"
				? { tokensUsed: result.tokensUsed }
				: {}),
			...(errorMessage ? { errorMessage } : {}),
			...(security && {
				metadata: {
					...baseEvent.metadata,
					...security,
				},
			}),
			...(result.isError && resultErrorCode && { errorCode: resultErrorCode }),
		} as McpEvent;
		trackMcpEvent(agent.env, event);
		emitMcpAuditEvent(agent.env, event, waitUntil);
		if (payloadCaptureActive(agent.env, capturePayloads)) {
			// A masked response keeps the caller's arguments out of the capture too.
			const inputCap = redactAndTruncate(
				result._meta?.["tedix/personalDataRedaction"]
					? redactPersonalDataValue(args)
					: args,
			);
			const outputCap = redactAndTruncate(result);
			capturePayloadRecord(
				agent.env,
				agent.ctx,
				{
					traceId: agent.traceId ?? "",
					executionId: options.executionId ?? "",
					appId: agent.appId ?? "",
					appSlug: agent.appSlug ?? "",
					organizationId: agent.app?.organizationId ?? "",
					toolName: tool.toolId,
					eventType: "tool_call",
					success: result.isError ? 0 : 1,
					errorCode: event.errorCode ?? "",
					durationMs: event.durationMs ?? 0,
					timestamp: event.timestamp,
					userId: event.userId ?? "",
					tediId: event.tediId ?? "",
					authType: event.authType ?? "",
					inputArgs: inputCap.json,
					inputBytes: inputCap.bytes,
					outputBody: outputCap.json,
					outputBytes: outputCap.bytes,
					truncated: inputCap.truncated || outputCap.truncated ? 1 : 0,
				},
				capturePayloads,
			);
		}
		return result;
	} catch (error) {
		const event: McpEvent = {
			...baseEvent,
			success: false,
			durationMs: Date.now() - startTime,
			errorCode: normalizeMcpErrorCode(error),
			errorMessage: truncateErrorMessage(
				error instanceof Error ? error.message : String(error),
			),
		} as McpEvent;
		trackMcpEvent(agent.env, event);
		emitMcpAuditEvent(agent.env, event, waitUntil);
		if (payloadCaptureActive(agent.env, capturePayloads)) {
			const inputCap = redactAndTruncate(
				capturePayloads &&
					tool.sensitiveData === true &&
					(await personalDataRedactionEnabled(agent))
					? redactPersonalDataValue(args)
					: args,
			);
			capturePayloadRecord(
				agent.env,
				agent.ctx,
				{
					traceId: agent.traceId ?? "",
					executionId: options.executionId ?? "",
					appId: agent.appId ?? "",
					appSlug: agent.appSlug ?? "",
					organizationId: agent.app?.organizationId ?? "",
					toolName: tool.toolId,
					eventType: "tool_call",
					success: 0,
					errorCode: normalizeMcpErrorCode(error),
					durationMs: event.durationMs ?? 0,
					timestamp: event.timestamp,
					userId: event.userId ?? "",
					tediId: event.tediId ?? "",
					authType: event.authType ?? "",
					inputArgs: inputCap.json,
					inputBytes: inputCap.bytes,
					outputBody: "",
					outputBytes: 0,
					truncated: inputCap.truncated ? 1 : 0,
				},
				capturePayloads,
			);
		}
		throw error;
	}
}
