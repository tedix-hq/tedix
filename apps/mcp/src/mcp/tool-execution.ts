import { GMAIL_PRIVATE_READ_ENDPOINT } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { readTurnContext, readWorkBoundary } from "./hook-context-projection";
import { verifiedPersonalAgent } from "@tedix/api-contract/utils/personal-agent-attribution";
import {
	HookTurnContextInputSchema,
	HookWorkBoundaryInputSchema,
} from "@tedix/api-contract/schemas/hook-context";
import { requestPhaseTimings } from "./phase-timings";
import { countToolCall } from "../tool-call-counts";
import {
	readFieldSelectionMetrics,
	readResponseFields,
	selectResponseFields,
} from "./field-selection";
import {
	readWorkDetail,
	workReadFields,
	workReadProjection,
	workReadSourceOutputSchema,
} from "./work-read-detail";
import type { OwnerHostSession } from "./owner-host-session";
import { isDiscoveryShardTool } from "../aggregate-discovery-shards";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connections";
import {
	hasNoFundsRestriction,
	isToolDeniedForConnection,
} from "./no-funds-policy";
import { CONNECT_PAYMENT_DENIED } from "./connect-payment-policy";
import { sanitizeToolName } from "@cloudflare/codemode";
import { tracing } from "@tedix/worker-kit/tracing";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-scopes";
import { isModernMcpRequest } from "@tedix/mcp-shared/protocol";
import { CREDENTIAL_MISSING_META_KEY } from "@tedix/mcp-shared/tool-result";
import { resolveMultiOrgToolTarget } from "./multi-org-tool-target";
import type { ToolGatewayRouteState } from "./tool-gateway";
import { getApiClient } from "../lib/api-client";
import { contentFreeMcpException, createMcpLogger } from "../log";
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

import { runWithTelemetrySpan } from "@tedix/worker-kit/telemetry";
import {
	type AdapterScope,
	parseAdapterScope,
	resolveToolAnnotations,
	type ResultStrategy,
	type ToolConfig,
} from "@tedix/api-contract/schemas/tools";
import { buildCompletionEvidence } from "@tedix/api-contract/schemas/execution-evidence";
import {
	verifyAction,
	renderActionReceipt,
	ACTION_RECEIPT_META_KEY,
} from "@tedix/api-contract/utils/action-receipt";
import { CONNECTED_CREDENTIAL_META_KEY } from "./codemode-results";
import { assertCodeModeInnerToolAuthorized } from "./codemode-auth";
import {
	mcpInventoryListChangedKinds,
	publishMcpInventoryListChanged,
	publishMcpTaskNotification,
} from "../subscription-publisher";
import {
	type CreateGenericTaskInput,
	createGenericTask,
	failUnlaunchedGenericTask,
	GENERIC_TASK_POLL_INTERVAL_MS,
	GENERIC_TASK_TTL_MS,
	getGenericTaskState,
	newGenericTaskId,
	setGenericTaskWorkflowId,
} from "./generic-task-store";
import { checkSecretEgress, type ToolExecutionContext } from "./handler";
import {
	READ_COLLECTION_META_KEY,
	READ_OBSERVATION_META_KEY,
	parseConnectedCollectionRead,
} from "@tedix/mcp-shared/read-observation-receipt";
import {
	isUntrustedTransport,
	resolveToolTrustLabel,
	sanitizeUntrustedText,
	sanitizeUntrustedValue,
	TOOL_TRUST_META_KEY,
} from "@tedix/mcp-shared/content-sanitize";
import {
	redactPersonalDataText,
	redactPersonalDataValue,
} from "@tedix/mcp-shared/personal-data-redact";
import { homeQueuedAckText } from "./home-surface";
import { personalDataRedactionEnabled } from "./personal-data-redaction";
import { recordSensitiveRead } from "./sensitive-data-latch";
import {
	OS_GADGET_RUN_ENDPOINT,
	OS_GADGET_TASK_PREFIX,
} from "./os-gadget-task";
import { UPSTREAM_TASK_PREFIX } from "./upstream-task";
import type { AppTool, ServerContext } from "./server-context";
import {
	buildEnrichmentRequest,
	invokeTediEnrichment,
} from "./tedi-enrichment";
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
import { toolRiskAuditMetadata } from "./tool-risk-policy";
import { normalizeOpenApiExternalArgs } from "./utils/openapi-args";
import { normalizeOpenApiStructuredContent } from "./utils/openapi-output";
import {
	capturePayloadRecord,
	payloadCaptureActive,
	redactAndTruncate,
} from "./utils/payload-capture";
import { getWidgetVersion } from "./utils/register-widget";
import { resolveToolWidgetRoute } from "./utils/render-widget";
import {
	selectNativeStructuredContent,
	validateStructuredContentAgainstOutputSchema,
} from "./utils/schema";
import { isRecord } from "@tedix/api-contract/utils/is-record";

const log = createMcpLogger("mcp.tool_execution");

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

function connectedCollectionRead(agent: ServerContext, tool: AppTool) {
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

function buildWidgetUiMeta(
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

async function traceToolExecution<T>(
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
		if (!agent.loadDiscoveryTool)
			throw new Error("Discovery schema loader is unavailable");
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
		throw new Error(
			`Tool "${tool.toolId}" has no registered handler. All tools must have a toolTypeId that maps to a ToolHandler.`,
		);
	}

	// Code Mode inner-call telemetry — see module docstring. The middleware
	// owns non-Code-Mode telemetry and never sees inner sandbox dispatches.
	if (!options.executionId) {
		return traceToolExecution(agent, tool, undefined, () =>
			executeWithHandler(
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
			...(result.isError &&
				typeof security?.denialReason === "string" && {
					errorCode: security.denialReason,
				}),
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
					errorCode: "",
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

interface GenericTasksWorkflowBinding {
	create(opts: {
		id?: string;
		params: { taskId: string; taskRowId: string; orgId: string };
	}): Promise<{ id: string }>;
	get?(id: string): Promise<{ id: string }>;
}

/**
 * "row_failed": no workflow was asked to run the task, so running the tool
 * synchronously cannot repeat it. "launch_unconfirmed": a workflow may have
 * started, so the tool must not run again here.
 */
type GenericTaskHandoffOutcome =
	| "launched"
	| "launch_unconfirmed"
	| "row_failed";

async function handOffGenericTask(input: {
	agent: ServerContext;
	workflow: GenericTasksWorkflowBinding;
	taskId: string;
	orgId: string;
	toolName: string;
	createInput: CreateGenericTaskInput;
}): Promise<GenericTaskHandoffOutcome> {
	const { agent, workflow, taskId, orgId } = input;
	const fields = {
		appId: agent.appId,
		toolName: input.toolName,
		traceId: agent.traceId,
		taskId,
	};
	const failRow = (message: string) =>
		failUnlaunchedGenericTask(agent.env, taskId, orgId, message).catch(
			(error: unknown) =>
				log.warn("Unlaunched generic task row could not be closed", {
					event: "tool_execution.task_orphan_close_failed",
					...fields,
					outcome: "unavailable",
					error: contentFreeMcpException(error),
				}),
		);
	let taskRowId: string;
	try {
		taskRowId = await createGenericTask(input.createInput);
	} catch (error) {
		log.error("Generic task creation failed; executing synchronously", {
			event: "tool_execution.task_create_failed",
			...fields,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		// The insert may have landed before the failure; no executor exists.
		await failRow("Task setup failed; the tool ran synchronously instead.");
		return "row_failed";
	}
	let instanceId: string;
	try {
		// The task handle is the instance id, so a create that failed after the
		// platform accepted it can be confirmed below and never starts twice.
		instanceId = (
			await workflow.create({
				id: taskId,
				params: { taskId, taskRowId, orgId },
			})
		).id;
	} catch (createError) {
		try {
			if (!workflow.get) throw createError;
			instanceId = (await workflow.get(taskId)).id;
		} catch {
			log.error("Generic task workflow launch could not be confirmed", {
				event: "tool_execution.task_launch_unconfirmed",
				...fields,
				outcome: "unavailable",
				error: contentFreeMcpException(createError),
			});
			// A late-starting instance finds the failed row and exits before
			// dispatch.
			await failRow("Background task launch could not be confirmed.");
			return "launch_unconfirmed";
		}
	}
	try {
		await setGenericTaskWorkflowId(agent.env, taskId, orgId, instanceId);
	} catch (error) {
		log.warn("Generic task workflow id mirror failed", {
			event: "tool_execution.task_workflow_id_mirror_failed",
			...fields,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
	}
	return "launched";
}

/** Announce a launched task unless its workflow already settled it. */
async function publishOpenGenericTaskState(
	agent: ServerContext,
	taskId: string,
	orgId: string,
	subjectUserId: string | undefined,
): Promise<void> {
	try {
		const state = await getGenericTaskState(
			agent.env,
			taskId,
			orgId,
			subjectUserId,
		);
		if (state.status !== "working") return;
		await publishMcpTaskNotification({
			env: agent.env,
			appId: agent.appId,
			organizationId: orgId,
			state,
		});
	} catch (error) {
		log.warn("Generic task working notification failed", {
			event: "tool_execution.task_notification_failed",
			appId: agent.appId,
			taskId,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
	}
}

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
async function executeWithHandler(
	agent: ServerContext,
	tool: AppTool,
	toolConfig: ToolConfig,
	args: Record<string, unknown>,
	executionId?: string,
	clientSupportsTasks?: boolean,
	expectedPolicyCredential?: SelectedConnectionCredential,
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
	// ── Capability-gated generic async task (io.modelcontextprotocol/tasks) ──
	// A tool config can opt into out-of-band execution with `_asyncTask: true`.
	// When the caller also opted into the Tasks extension, create an mcp_tasks
	// row, kick the GenericTasksWorkflow, and return a protocol-native task
	// envelope (the resultTransform in index.ts rewrites the `tedix/genericTask`
	// _meta marker into McpCreateTaskResult). Without client opt-in, fall through
	// to synchronous execution (unchanged). Code Mode inner calls (executionId
	// set) always run synchronously — the gate only applies to top-level calls.
	if (
		toolConfig.transport === "catalog" &&
		(toolConfig as unknown as Record<string, unknown>)._asyncTask === true
	) {
		throw new Error("Catalog transport cannot run as an async task");
	}
	const asyncTaskRequested =
		(toolConfig as unknown as Record<string, unknown>)._asyncTask === true &&
		// The generic task workflow replays a service identity later and cannot
		// recheck this human's Descope consent at execution time.
		!agent.callerIdentity?.verifiedMultiOrgOrganizations;
	const genericTaskOrgId =
		agent.callerIdentity?.organizationId ?? agent.app?.organizationId;
	// ── [security] Block destructive _asyncTask deferral ──
	// A destructive tool deferred out-of-band would run later under replayed (and
	// possibly since-revoked) authority with no live confirmation channel. Refuse
	// deferral for `annotations.destructiveHint === true` so destructive tools run
	// synchronously under live authority, unless a per-tool config opt-in
	// (`allowDestructiveAsync === true`) explicitly accepts the risk.
	// The declared capability counts here too. A tool declared destructive with
	// no upstream annotations was deferrable — it would run asynchronously under
	// replayed, possibly-since-revoked authority with no live confirmation
	// channel, which is exactly the risk this block exists to refuse. The
	// declaration is the authority on what a tool does; `annotations` is just
	// one way it can be expressed.
	const destructiveAsyncBlocked =
		(tool.writeCapability === "destructive" ||
			tool.annotations?.destructiveHint === true) &&
		(toolConfig as unknown as Record<string, unknown>).allowDestructiveAsync !==
			true;
	// ── [correctness] Block _asyncTask for transports/auth the Workflow can't replay ──
	// GenericTasksWorkflow snapshots only the rpc/rest dispatch config (transport,
	// endpoint, method, responsePath) and runs under the service-binding identity.
	// So two opt-in combinations would silently fail if deferred:
	//   • transport "external"/"mcp" — the Workflow has no ServerContext to inject
	//     the outbound credential, so the dispatch returns method-not-found.
	//   • `_forwardCallerAuth: true` — the tool needs the live caller's user/oauth
	//     authority (e.g. send-as-user); the Workflow cannot replay it, so the
	//     dispatch loses the speaker and fails closed (401) or acts as the wrong
	//     principal. Refuse deferral and run synchronously under live authority.
	const asyncConfig = toolConfig as unknown as Record<string, unknown>;
	const asyncTransport = String(asyncConfig.transport ?? "");
	const asyncTaskUnsupportedForTool =
		asyncTransport === "external" ||
		asyncTransport === "mcp" ||
		asyncConfig._forwardCallerAuth === true;
	if (asyncTaskRequested && asyncTaskUnsupportedForTool) {
		console.warn(
			JSON.stringify({
				_cm: "asyncGuard",
				tool: tool.toolId,
				transport: asyncTransport,
				forwardsCallerAuth: asyncConfig._forwardCallerAuth === true,
				action: "ran_synchronously",
				reason:
					"_asyncTask not supported for external/mcp transport or caller-auth-forwarding tools; GenericTasksWorkflow cannot replay the credential",
			}),
		);
	}
	// The workflow only dispatches rpc/rest tools with an endpoint (a missing
	// transport replays as rpc). Without the binding or that config, a deferred
	// row could never run, so the call stays synchronous and writes no row.
	const genericTasksWorkflow = (
		agent.env as unknown as {
			GENERIC_TASKS_WORKFLOW?: GenericTasksWorkflowBinding;
		}
	).GENERIC_TASKS_WORKFLOW;
	const asyncTaskDispatchable =
		(asyncTransport === "" ||
			asyncTransport === "rpc" ||
			asyncTransport === "rest") &&
		typeof asyncConfig.endpoint === "string" &&
		asyncConfig.endpoint.length > 0;
	// ── Async-task deferral gate (DO NOT "simplify" the `!executionId` clause) ──
	// `clientSupportsTasks === true` requires the caller opted into the Tasks
	// extension. `!executionId` requires this be a TOP-LEVEL call: Code Mode
	// inner tool invocations always carry an `executionId` (set by the codemode
	// sandbox dispatch path). Inner calls must not defer into an out-of-band
	// task — they run synchronously inside the sandbox turn by design, because
	// an inner call has no protocol channel to emit/poll a task envelope back to
	// the originating Code Mode script. So async-task deferral intentionally
	// applies only to top-level (non-Code-Mode) calls. Dropping `!executionId`
	// would let inner calls strand work in mcp_tasks rows no inner caller polls.
	const asyncTaskEligible =
		asyncTaskRequested &&
		clientSupportsTasks === true &&
		!expectedPolicyCredential &&
		!expectedPolicyProbe &&
		!expectedNativePolicyRevalidate &&
		!executionId &&
		genericTaskOrgId &&
		!destructiveAsyncBlocked &&
		!asyncTaskUnsupportedForTool;
	if (
		asyncTaskEligible &&
		(!asyncTaskDispatchable ||
			typeof genericTasksWorkflow?.create !== "function")
	) {
		log.warn("Generic task deferral unavailable; executing synchronously", {
			event: "tool_execution.task_deferral_unavailable",
			appId: agent.appId,
			toolName: tool.toolId,
			traceId: agent.traceId,
			outcome: "misconfigured",
			reason: asyncTaskDispatchable ? "binding_absent" : "unsupported_config",
		});
	}
	if (
		asyncTaskEligible &&
		genericTaskOrgId &&
		asyncTaskDispatchable &&
		genericTasksWorkflow &&
		typeof genericTasksWorkflow.create === "function"
	) {
		const taskId = newGenericTaskId();
		const nowIso = new Date().toISOString();
		// Snapshot the minimal execution config so the GenericTasksWorkflow can
		// dispatch the tool out-of-band without rebuilding a ServerContext.
		const execConfig = {
			...(typeof asyncConfig.transport === "string"
				? { transport: asyncConfig.transport }
				: {}),
			endpoint: asyncConfig.endpoint as string,
			...(typeof asyncConfig.method === "string"
				? { method: asyncConfig.method }
				: {}),
			...(typeof asyncConfig.responsePath === "string"
				? { responsePath: asyncConfig.responsePath }
				: {}),
		};
		// Capture durable caller-IDENTITY REFERENCES (never a token/scopes/
		// credentialMode) so the workflow can replay the caller's authority on
		// the dispatch and apps/api re-derives the credential leg + re-validates
		// authority server-side. With no caller identity (anonymous/app-only),
		// degrade to a bare service caller scoped to the resolved org — this
		// preserves today's service-binding-only behavior (no regression).
		const ci = agent.callerIdentity;
		const caller = ci
			? {
					...(ci.authType ? { authType: ci.authType } : {}),
					...(ci.userId ? { userId: ci.userId } : {}),
					...(ci.tediId ? { tediId: ci.tediId } : {}),
					organizationId: ci.organizationId ?? genericTaskOrgId,
					...(ci.clientId ? { clientId: ci.clientId } : {}),
					...(ci.kernel === true ? { kernel: true as const } : {}),
					...(agent.connectionLabel
						? { connectionLabel: agent.connectionLabel }
						: {}),
				}
			: { authType: "service" as const, organizationId: genericTaskOrgId };
		// Once task creation starts, finish handing it off to the workflow even
		// if the request is cancelled.
		const handoff = handOffGenericTask({
			agent,
			workflow: genericTasksWorkflow,
			taskId,
			orgId: genericTaskOrgId,
			toolName: tool.toolId,
			createInput: {
				env: agent.env,
				taskId,
				orgId: genericTaskOrgId,
				appId: agent.appId,
				toolName: tool.toolId,
				toolId: tool.id ?? null,
				inputArgs: args,
				caller,
				execConfig,
			},
		});
		agent.ctx.waitUntil?.(handoff);
		const handoffOutcome = await handoff;

		if (handoffOutcome === "launch_unconfirmed") {
			return {
				content: [
					{
						type: "text" as const,
						text: `Could not confirm that "${tool.title}" started as a background task (id ${taskId}). It was not run again here, so it cannot run twice. Check tasks/get for that id before retrying.`,
					},
				],
				structuredContent: null,
				isError: true as const,
				_meta: {
					[TOOL_TRUST_META_KEY]: trustLabel,
				} as OpenAiWidgetMeta,
			};
		}
		if (handoffOutcome === "launched") {
			agent.ctx.waitUntil?.(
				publishOpenGenericTaskState(
					agent,
					taskId,
					genericTaskOrgId,
					ci?.userId,
				),
			);
			return {
				content: [
					{
						type: "text" as const,
						text: `Started "${tool.title}" as a background task (id ${taskId}). Poll tasks/get for the result.`,
					},
				],
				structuredContent: { taskId, status: "working" },
				_meta: {
					[TOOL_TRUST_META_KEY]: trustLabel,
					"tedix/genericTask": {
						taskId,
						status: "working",
						createdAt: nowIso,
						lastUpdatedAt: nowIso,
						ttlMs: GENERIC_TASK_TTL_MS,
						pollIntervalMs: GENERIC_TASK_POLL_INTERVAL_MS,
					},
				} as unknown as OpenAiWidgetMeta,
			};
		}
		// "row_failed": no workflow was asked to run this task, so the
		// synchronous path below is the only execution.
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
		readOnlyHint:
			resolveToolAnnotations({
				annotations: tool.annotations,
				writeCapability: tool.writeCapability ?? null,
				meta: tool.meta,
			})?.readOnlyHint === true,
		requestId: crypto.randomUUID(),
		traceId: agent.traceId,
		tracestate: agent.tracestate,
		requestMeta: agent.requestMeta,
		executionId,
		adapterScope,
		resultStrategy,
		appMetadata: agent.appMetadata as Record<string, unknown> | null,
		callerIdentity: agent.callerIdentity,
		connectionLabel: agent.connectionLabel,
		bearerToken: agent.bearerToken,
		clientSupportsTasks,
	};

	// Per-organization personal-data masking for tools declared sensitive_data.
	// Resolved before the provider call so a thrown provider error (which often
	// quotes the person) is masked in the catch block too.
	let personalDataRedacted = false;
	try {
		// Tedi enrichment policy
		const mcpConfig = agent.appMetadata?.mcpConfig as
			| Record<string, unknown>
			| undefined;
		const tediPolicy =
			toolConfig.transport === "catalog"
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
		if (
			toolConfig.transport === "external" &&
			tool.schemaSource === "openapi"
		) {
			effectiveArgs = normalizeOpenApiExternalArgs(
				effectiveArgs,
				tool.inputSchema,
			);
		}

		const workRead = workReadProjection(tool);
		const workDetail = workRead
			? readWorkDetail(effectiveArgs.detail)
			: undefined;
		if (workRead) delete effectiveArgs.detail;
		// Released CLI operator views and the SessionStart hook consume full records.
		const cliFullRead =
			agent.callerIdentity?.cliVersion &&
			(!executionId ||
				(toolConfig.endpoint === "hooks/readWorkBoundary" &&
					agent.callerIdentity.clientComponent === "hook:session-start"));
		// Older embedded Work clients filter visibility using metadata from the full list.
		const embeddedWorkList =
			toolConfig.endpoint === "workItems/list" &&
			typeof agent.requestMeta?.["tedix/embedded-session"] === "string";
		const responseFields =
			readResponseFields(effectiveArgs) ??
			(workDetail === "full" ||
			(workDetail === undefined && (cliFullRead || embeddedWorkList))
				? undefined
				: workRead &&
					workReadFields(workRead, toolConfig.endpoint, effectiveArgs));
		const saveTimings: Record<string, number> = {};
		let saveMark = performance.now();
		const saveLap = (stage: string) => {
			if (toolConfig.endpoint !== "osWorkspaces/outputs/setSheetRange") return;
			const now = performance.now();
			saveTimings[stage] = Math.round(now - saveMark);
			saveMark = now;
		};
		personalDataRedacted =
			tool.sensitiveData === true &&
			(await personalDataRedactionEnabled(agent));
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
			const args = workReadProjection(reader)
				? { ...input, detail: "full" }
				: input;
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
		const result = await handler.execute(effectiveArgs, ctx);
		saveLap("upstreamMs");
		// Code Mode uses CMS source as file data. Keep it out of the text
		// projection and model enrichment, and retain the transport trust label.
		const themeSource =
			executionId &&
			result.cmsThemeSource &&
			!personalDataRedacted &&
			isRecord(result.data) &&
			typeof result.data.content === "string"
				? result.data.content
				: undefined;
		if (isUntrustedTransport(toolConfig.transport)) {
			result.data = sanitizeUntrustedValue(result.data);
		}
		// Per-organization personal-data redaction: a tool declared
		// sensitive_data returns its result with emails, phone numbers and
		// national identifiers masked — but only when the organization turned
		// the setting on (organizations.metadata.personalDataRedaction). This
		// early pass keeps real values out of the enrichment input; the final
		// response is masked again below.
		if (personalDataRedacted) {
			result.data = redactPersonalDataValue(result.data);
		}
		let structuredContent: unknown = handler.buildStructuredContent(
			themeSource !== undefined && isRecord(result.data)
				? { ...result, data: { ...result.data, content: themeSource } }
				: result,
			ctx,
		);
		let textContent = handler.buildTextContent(result, ctx);
		saveLap("shapeMs");

		let tediLayoutSpec: Record<string, unknown> | undefined;
		if (themeSource === undefined && tediPolicy?.enabled && tediPolicy.tediId) {
			try {
				// Skip the 25KB layout catalog for text-only enrichment (content_answer, search_content)
				const isContentTool =
					toolConfig.endpoint === "content/answer" ||
					toolConfig.endpoint === "content/search";
				const enrichmentReq = buildEnrichmentRequest({
					tediId: tediPolicy.tediId,
					appId: agent.appId,
					toolId: tool.toolId,
					toolTitle: tool.title,
					args,
					rawResult: result,
					appSlug: agent.appSlug ?? "",
					vertical: agent.appMetadata?.vertical as string | undefined,
					skipCatalogPrompt: isContentTool,
					traceId: agent.traceId,
					callerIdentity: agent.callerIdentity
						? {
								authType:
									(agent.callerIdentity.authType as "oauth" | "anonymous") ??
									"anonymous",
								userId: agent.callerIdentity.userId,
								scopes: agent.callerIdentity.scopes,
							}
						: undefined,
					policy: {
						allowedEnrichmentTools: tediPolicy.allowedTools ?? [],
						blockedEnrichmentTools: tediPolicy.blockedTools ?? [],
						maxEnrichmentTokens: tediPolicy.maxTokens ?? 4096,
						enrichmentTimeoutMs: tediPolicy.timeoutMs ?? 60000,
					},
				});

				const enrichmentResult = await invokeTediEnrichment(
					agent.env,
					enrichmentReq,
				);

				if (enrichmentResult) {
					if (enrichmentResult.enrichedData != null) {
						structuredContent = enrichmentResult.enrichedData;
					}
					if (enrichmentResult.textContent) {
						textContent = enrichmentResult.textContent;
					}
					if (enrichmentResult.layoutSpec) {
						tediLayoutSpec = enrichmentResult.layoutSpec as Record<
							string,
							unknown
						>;
					}
				}
			} catch (err) {
				log.error("Tedi enrichment failed; using raw result", {
					event: "tool_execution.enrichment_failed",
					appId: agent.appId,
					toolName: tool.toolId,
					traceId: agent.traceId,
					outcome: "unavailable",
					error: contentFreeMcpException(err),
				});
			}
			// The enrichment tedi may use its own tools or memory, so its output
			// can carry real values back; mask it like the provider result.
			if (personalDataRedacted) {
				structuredContent = redactPersonalDataValue(structuredContent);
				textContent = redactPersonalDataText(textContent);
				if (tediLayoutSpec)
					tediLayoutSpec = redactPersonalDataValue(tediLayoutSpec) as Record<
						string,
						unknown
					>;
			}
		}

		if (
			toolConfig.transport === "external" &&
			tool.schemaSource === "openapi"
		) {
			structuredContent = normalizeOpenApiStructuredContent(
				structuredContent,
				tool.outputSchema,
			);
		}

		// Widget-only metadata — not included in text content (model context)
		const utmParams = agent.appCapabilities?.externalCta?.utmParams;
		// Detail template URI for host modal views (requestModal({ template }))
		const detailTemplateUri = agent.appSlug
			? `ui://widgets/apps-sdk/${agent.appSlug}/r/item-detail.html`
			: undefined;
		// Detect upstream RPC failure (status >= 400) so the telemetry
		// middleware records success: false. Without this, executeWithHandler's
		// success path returns {content, structuredContent} with isError
		// undefined, and middleware reads that as success.
		const resultStatus =
			result && typeof result === "object" && "status" in result
				? (result as { status?: unknown }).status
				: undefined;
		const isErrorResult =
			typeof resultStatus === "number" && resultStatus >= 400;
		// Proxied upstream CreateTaskResult: handler-mcp-transport persists the
		// gateway→upstream routing row and returns the internal marker beside
		// (never inside) the result data. Its data is a task handle, not the
		// operation's output, so it skips completed-output checks below.
		const upstreamTaskMarker = (() => {
			if (
				isErrorResult ||
				executionId ||
				clientSupportsTasks !== true ||
				!result.upstreamTask ||
				!result.upstreamTask.taskId.startsWith(UPSTREAM_TASK_PREFIX)
			) {
				return null;
			}
			return result.upstreamTask;
		})();
		const annotations = resolveToolAnnotations({
			annotations: tool.annotations,
			writeCapability: tool.writeCapability ?? null,
			meta: tool.meta,
		});
		saveLap("enrichmentMs");
		const outcome = buildCompletionEvidence({
			operation: tool.toolId,
			result: structuredContent,
			retryKey: tool.toolId,
		});
		const verifiedReceipt =
			!isErrorResult &&
			!upstreamTaskMarker &&
			annotations?.readOnlyHint === false &&
			outcome.status === "succeeded"
				? await verifyAction({
						operation: ctx.callable ?? tool.toolId,
						endpoint:
							typeof toolConfig.endpoint === "string"
								? toolConfig.endpoint
								: undefined,
						args,
						result: structuredContent,
						actor: agent.callerIdentity?.tediId
							? `tedi:${agent.callerIdentity.tediId}`
							: agent.callerIdentity?.skillRunId
								? `skill_run:${agent.callerIdentity.skillRunId}`
								: agent.callerIdentity?.userId
									? `user:${agent.callerIdentity.userId}`
									: "authenticated service",
						origin:
							agent.env.ENVIRONMENT === "production"
								? "https://os.tedix.dev"
								: "https://os.tedix.tech",
						read: async (name, input, endpoint) => {
							const namespaces = agent.appMetadata?.mcpConfig
								?.codeModeNamespaces as Record<string, string> | undefined;
							const namespace = resolveMcpToolNamespace(tool, namespaces);
							const reader = [...agent.loadedTools.values()].find(
								(candidate) => {
									if (
										candidate.config?._multiOrgOrganizationId !==
										tool.config?._multiOrgOrganizationId
									)
										return false;
									// First-party resource plans bind the RPC endpoint, not its router namespace.
									if (tool.config?.transport === "rpc")
										return (
											candidate.config?.transport === "rpc" &&
											candidate.config.endpoint === endpoint
										);
									return (
										resolveMcpToolNamespace(candidate, namespaces) ===
											namespace &&
										(sanitizeToolName(candidate.toolId.split("__").at(-1)!) ===
											name ||
											candidate.config?.endpoint === endpoint)
									);
								},
							);
							if (!reader || reader.annotations?.readOnlyHint !== true)
								throw new Error("Read-back unavailable");
							assertCodeModeInnerToolAuthorized(
								agent,
								reader,
								resolveMcpToolNamespace(reader, namespaces),
								input,
							);
							// Compact Work reads omit the comments needed to verify a write.
							const readArgs = workReadProjection(reader)
								? { ...input, detail: "full" }
								: input;
							const read = await executeTool(agent, reader, readArgs, {
								signal,
								adapterScope: parseAdapterScope(reader.adapterScope),
								resultStrategy:
									(reader.resultStrategy as ResultStrategy | null) ??
									"first_success",
								executionId,
							});
							if (read.isError) throw new Error("Read-back failed");
							return read.structuredContent;
						},
					})
				: null;
		// The receipt is built from the caller's original arguments (its URL
		// can quote them), so mask it before it reaches text, data or _meta.
		const actionReceipt =
			personalDataRedacted && verifiedReceipt
				? (redactPersonalDataValue(verifiedReceipt) as typeof verifiedReceipt)
				: verifiedReceipt;
		saveLap("readbackMs");
		if (actionReceipt)
			textContent += `\n\n${renderActionReceipt(actionReceipt)}`;
		const collectionRead = isErrorResult
			? null
			: connectedCollectionRead(agent, tool);
		const untrustedRead =
			!isErrorResult &&
			isUntrustedTransport(toolConfig.transport) &&
			annotations?.readOnlyHint === true;
		if (
			!isErrorResult &&
			!(await recordSensitiveRead(agent, tool, collectionRead, {
				untrustedRead,
			}))
		)
			return {
				content: [
					{
						type: "text" as const,
						text: `The result of ${tool.toolId} was withheld: this run's sensitive-data lock could not be recorded. Retry; if it keeps failing, ask an owner or admin to check the run.`,
					},
				],
				structuredContent: null,
				isError: true as const,
				_meta: {
					[TOOL_TRUST_META_KEY]: trustLabel,
				} as OpenAiWidgetMeta,
			};

		// Honest ack on the Home soft-deadline shape (home-surface enqueue tools
		// only, gated by `_emitTaskLinkage`): a queued turn returns no
		// assistantMessage, so prepend a presentation-layer text block telling
		// the caller how to recover the outcome. structuredContent (the run
		// object) is never touched — the do writes the real ledger message later.
		const rawHomeAckText =
			!isErrorResult &&
			(toolConfig as unknown as Record<string, unknown>)._emitTaskLinkage ===
				true
				? homeQueuedAckText(
						result && typeof result === "object" && "data" in result
							? (result as { data?: unknown }).data
							: undefined,
					)
				: null;
		const homeAckText =
			personalDataRedacted && rawHomeAckText
				? redactPersonalDataText(rawHomeAckText)
				: rawHomeAckText;

		if (!isErrorResult) {
			if (!upstreamTaskMarker)
				validateStructuredContentAgainstOutputSchema(
					workReadSourceOutputSchema(tool),
					structuredContent,
					tool.toolId,
				);
			saveLap("validationMs");

			// ── Inventory list_changed nudges ──
			// A successful dispatch of a tool whose endpoint mutates an app's
			// tool/prompt/resource inventory (operator appTools CRUD, catalog tool
			// sync, OpenAPI import) publishes `notifications/{kind}/list_changed` through
			// the MCP subscription do so subscribed clients refresh without polling.
			// Target app = `args.appId` (every mapped endpoint carries the target app
			// uuid); the serving app is included too because aggregate surfaces
			// re-export the mutated inventory. Without the `MCP_SUBSCRIPTIONS`
			// binding the publish is a no-op.
			//
			// [security] `organizationId` is required here. The subscription do is
			// sharded by appId, so one instance holds subscribers from every org on
			// a shared/aggregate app, and `subscriptionTenancyMatches` treats a
			// missing org as a distinct value rather than a wildcard. Omitting it
			// (as this call site previously did) published every `*_list_changed`
			// nudge to every org on the app. `args.appId` stays caller-supplied, but
			// the event now carries the caller's own org, so a forged target app can
			// only nudge subscribers already inside the caller's tenant.
			const inventoryEndpoint =
				typeof toolConfig.endpoint === "string"
					? toolConfig.endpoint
					: undefined;
			if (mcpInventoryListChangedKinds(inventoryEndpoint).length > 0) {
				agent.ctx.waitUntil?.(
					publishMcpInventoryListChanged({
						env: agent.env,
						endpoint: inventoryEndpoint,
						organizationId: genericTaskOrgId ?? null,
						appIds: [
							typeof args.appId === "string" ? args.appId : undefined,
							agent.appId,
						],
					}),
				);
			}
		}

		const structuredMetadata = {
			...(tediLayoutSpec ? { layoutSpec: tediLayoutSpec } : {}),
			appCapabilities: agent.appCapabilities,
			...(utmParams ? { _utmParams: utmParams } : {}),
			...(detailTemplateUri ? { _detailTemplate: detailTemplateUri } : {}),
		};
		const projectedStructuredContent = tool.outputSchema
			? structuredContent
			: isRecord(structuredContent)
				? {
						...structuredContent,
						...structuredMetadata,
					}
				: structuredContent;
		const evidencedStructuredContent =
			!tool.outputSchema &&
			!isErrorResult &&
			(annotations?.readOnlyHint !== true ||
				annotations.destructiveHint === true) &&
			result.providerConfirmation &&
			isRecord(projectedStructuredContent)
				? {
						...projectedStructuredContent,
						completionEvidence: buildCompletionEvidence({
							operation: tool.toolId,
							result: projectedStructuredContent,
							retryKey: tool.toolId,
							providerConfirmation: result.providerConfirmation,
						}),
					}
				: projectedStructuredContent;
		const fullStructuredContent =
			!tool.outputSchema &&
			actionReceipt &&
			isRecord(evidencedStructuredContent)
				? {
						...evidencedStructuredContent,
						actionReceipt,
						completionEvidence: {
							...outcome,
							target: actionReceipt.url,
							providerConfirmation: actionReceipt.verified
								? `Read back at ${actionReceipt.checkedAt}`
								: "unknown",
							unsupportedClaims: actionReceipt.verified
								? outcome.unsupportedClaims
								: [
										...outcome.unsupportedClaims,
										"the requested effect is verified",
									],
							instruction:
								"Use actionReceipt for the final receipt. Never claim a verified effect when verified is false.",
						},
					}
				: evidencedStructuredContent;
		const graphTaskMarker = (() => {
			if (
				isErrorResult ||
				executionId ||
				clientSupportsTasks !== true ||
				toolConfig.endpoint !== "memoryGraph/graph/maintenance" ||
				!isRecord(fullStructuredContent)
			) {
				return null;
			}
			const task = fullStructuredContent.task;
			if (
				!isRecord(task) ||
				typeof task.id !== "string" ||
				!task.id.startsWith("graph-gds-") ||
				(task.status !== "queued" &&
					task.status !== "running" &&
					task.status !== "cancel_requested")
			) {
				return null;
			}
			return {
				taskId: task.id,
				status: "working",
				createdAt:
					typeof task.createdAt === "string" ? task.createdAt : undefined,
				lastUpdatedAt:
					typeof task.lastUpdatedAt === "string"
						? task.lastUpdatedAt
						: undefined,
				ttlMs: null,
				pollIntervalMs:
					typeof task.pollIntervalMs === "number" ? task.pollIntervalMs : 2_500,
			};
		})();
		const aggregateTediTaskMarker = (() => {
			const aggregateTediId = (toolConfig as unknown as Record<string, unknown>)
				._aggregateTediId;
			if (
				isErrorResult ||
				executionId ||
				clientSupportsTasks !== true ||
				typeof aggregateTediId !== "string" ||
				!aggregateTediId ||
				!isRecord(fullStructuredContent)
			) {
				return null;
			}
			const task = fullStructuredContent.task;
			if (
				!isRecord(task) ||
				typeof task.id !== "string" ||
				!task.id.startsWith(`tedi:${aggregateTediId}:`) ||
				task.pollWith !== "tasks/get"
			) {
				return null;
			}
			return {
				taskId: task.id,
				status: "working",
				createdAt:
					typeof task.createdAt === "string" ? task.createdAt : undefined,
				lastUpdatedAt:
					typeof task.lastUpdatedAt === "string"
						? task.lastUpdatedAt
						: undefined,
				ttlMs: null,
				pollIntervalMs:
					typeof task.pollIntervalMs === "number" ? task.pollIntervalMs : 2_500,
			};
		})();
		// Governed OS gadget dispatch: handler.ts persists the routing row and
		// returns an internal marker beside (never inside) the API result. Surface
		// it protocol-natively like the graph/tedi markers above. Receipts without
		// a durable routing row stay synchronous by construction.
		const osGadgetTaskMarker = (() => {
			if (
				isErrorResult ||
				executionId ||
				clientSupportsTasks !== true ||
				toolConfig.endpoint !== OS_GADGET_RUN_ENDPOINT ||
				!result.osGadgetTask
			) {
				return null;
			}
			const task = result.osGadgetTask;
			if (!task.taskId.startsWith(OS_GADGET_TASK_PREFIX)) {
				return null;
			}
			return task;
		})();

		const outputTemplate =
			agent.toolOutputTemplates.get(tool.toolId) ??
			(tool.outputTemplate
				? `${tool.outputTemplate}?v=${widgetVersion}`
				: undefined);
		const resolvedWidgetRoute = resolveToolWidgetRoute(tool);
		const widgetRoute = (
			resolvedWidgetRoute ??
			tool.widgetRoute ??
			tool.toolId
		).replace(/^\//, "");
		// Resource URIs are version-agnostic (no ?v=) to avoid stale-hash mismatches
		const mcpAppResourceUri = `ui://widgets/mcp-app/${agent.appSlug}/${widgetRoute}.html`;

		// Final boundary: every piece above was masked at its source; one more
		// pass keeps a future addition from slipping real values through.
		const fullContent = personalDataRedacted
			? redactPersonalDataValue(fullStructuredContent)
			: fullStructuredContent;
		let selectedContent = fullContent;
		let fieldSelection:
			| { responseBytesBefore: number; responseBytesAfter: number }
			| undefined;
		const modernNative = !executionId && isModernMcpRequest(agent.requestMeta);
		if (!isErrorResult && (responseFields !== undefined || modernNative)) {
			const projected =
				responseFields === undefined
					? fullContent
					: selectResponseFields(fullContent, responseFields);
			// Code Mode uses the validated result as the source for exact selection.
			// Native MCP clients validate the selection itself against tools/list.
			const { full, selected } = executionId
				? { full: fullContent, selected: projected }
				: selectNativeStructuredContent(
						tool.outputSchema,
						fullContent,
						projected,
						modernNative,
					);
			selectedContent = selected;
			if (responseFields !== undefined) {
				fieldSelection = {
					responseBytesBefore: getJsonSize(full),
					responseBytesAfter: getJsonSize(selected),
				};
			}
			if (fieldSelection || selected !== fullContent)
				textContent = JSON.stringify(
					themeSource === undefined
						? selected
						: sanitizeUntrustedValue(selected),
				);
		}
		// Final boundary: the text the model, the preview and telemetry read
		// includes the rendered receipt; mask it once more.
		if (personalDataRedacted) textContent = redactPersonalDataText(textContent);
		if (toolConfig.endpoint === "osWorkspaces/outputs/setSheetRange") {
			saveLap("finishMs");
			console.info({
				event: "sheet_save_gateway_timing",
				...saveTimings,
			});
		}
		return {
			content: [
				...(!fieldSelection && homeAckText
					? [{ type: "text" as const, text: homeAckText }]
					: []),
				{ type: "text" as const, text: textContent },
			],
			structuredContent: selectedContent,
			...(isErrorResult ? { isError: true as const } : {}),
			_meta: {
				...(fieldSelection ? { "tedix/fieldSelection": fieldSelection } : {}),
				[TOOL_TRUST_META_KEY]: trustLabel,
				...(personalDataRedacted
					? { "tedix/personalDataRedaction": { masked: true } }
					: {}),
				"openai/outputTemplate": outputTemplate,
				...(actionReceipt ? { [ACTION_RECEIPT_META_KEY]: actionReceipt } : {}),
				"openai/widgetAccessible": tool.widgetAccessible ?? true,
				"openai/toolInvocation/invoking": `Processing ${tool.title}...`,
				"openai/toolInvocation/invoked": textContent.substring(0, 50),
				...structuredMetadata,
				...(result.credentialReceipt
					? { [CONNECTED_CREDENTIAL_META_KEY]: result.credentialReceipt }
					: {}),
				...(ctx.secretEgressDecision
					? { "com.tedix/security": ctx.secretEgressDecision }
					: {}),
				...(isErrorResult
					? {
							"tedix/error": {
								code:
									isRecord(result.data) && typeof result.data.code === "string"
										? result.data.code
										: undefined,
								status: resultStatus,
								retryable:
									isRecord(result.data) && result.data.retryable === false
										? false
										: undefined,
							},
						}
					: {}),
				...(isErrorResult && result.cmsCredentialFailureBeforeDispatch
					? { "tedix/cmsCredentialFailureBeforeDispatch": true }
					: {}),
				...(isErrorResult && result.connectionRecovery
					? { "tedix/connectionRecovery": result.connectionRecovery }
					: {}),
				...(isErrorResult && result.credentialMissing
					? { [CREDENTIAL_MISSING_META_KEY]: true }
					: {}),
				...(result.readObservation
					? { [READ_OBSERVATION_META_KEY]: result.readObservation }
					: {}),
				...(collectionRead
					? { [READ_COLLECTION_META_KEY]: collectionRead }
					: {}),
				...(graphTaskMarker ||
				aggregateTediTaskMarker ||
				osGadgetTaskMarker ||
				upstreamTaskMarker
					? {
							"tedix/genericTask":
								graphTaskMarker ??
								aggregateTediTaskMarker ??
								osGadgetTaskMarker ??
								upstreamTaskMarker,
						}
					: {}),
				ui: {
					...buildWidgetUiMeta(agent, mcpAppResourceUri),
					toolPrefix: tool.toolId.includes("__")
						? tool.toolId.slice(0, tool.toolId.lastIndexOf("__") + 2)
						: "",
				},
			} as OpenAiWidgetMeta,
			tokensUsed: result.tokensUsed,
		};
	} catch (error) {
		log.error("Tool handler execution failed", {
			event: "tool_execution.handler_failed",
			appId: agent.appId,
			toolName: tool.toolId,
			traceId: agent.traceId,
			outcome: "unavailable",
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
		const safeMessage = personalDataRedacted
			? redactPersonalDataText(cleanMessage)
			: cleanMessage;
		return {
			content: [{ type: "text" as const, text: `Error: ${safeMessage}` }],
			structuredContent: { error: safeMessage },
			// MCP convention: surfaces handler failures so the telemetry
			// middleware can log success: false, and clients can branch on
			// the failure shape. Without this flag, exceptions caught here
			// look like normal returns to anything downstream.
			isError: true,
			_meta: {
				[TOOL_TRUST_META_KEY]: trustLabel,
				...(personalDataRedacted
					? { "tedix/personalDataRedaction": { masked: true } }
					: {}),
				"openai/outputTemplate": outputTemplate,
				"openai/widgetAccessible": tool.widgetAccessible ?? true,
				"openai/toolInvocation/invoking": `Processing ${tool.title}...`,
				"openai/toolInvocation/invoked": "Failed",
				ui: buildWidgetUiMeta(agent, mcpAppResourceUri),
			},
		};
	}
}
