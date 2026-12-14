import { readTurnContext, readWorkBoundary } from "./hook-context-projection";
import { verifiedPersonalAgent } from "@tedix/api-contract/utils/personal-agent-attribution";
import {
	HookTurnContextInputSchema,
	HookWorkBoundaryInputSchema,
} from "@tedix/api-contract/schemas/hook-context";
import { requestPhaseTimings } from "./phase-timings";
import {
	readResponseFields,
	ResponseSelectionError,
	selectResponseFields,
} from "./field-selection";
import {
	readWorkDetail,
	workReadFields,
	workReadProjection,
	workReadSourceOutputSchema,
} from "./work-read-detail";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connections";
import { hasNoFundsRestriction } from "./no-funds-policy";
import { sanitizeToolName } from "@cloudflare/codemode";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-scopes";
import { isModernMcpRequest } from "@tedix/mcp-shared/protocol";
import { CREDENTIAL_MISSING_META_KEY } from "@tedix/mcp-shared/tool-result";
import type { ToolGatewayRouteState } from "./tool-gateway";
import { contentFreeMcpException, createMcpLogger } from "../log";
import {
	parseAdapterScope,
	type ResultStrategy,
	type ToolConfig,
} from "@tedix/api-contract/schemas/tool-adapter-config";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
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
} from "../subscription-publisher";
import { type ToolExecutionContext } from "./handler";
import {
	READ_COLLECTION_META_KEY,
	READ_OBSERVATION_META_KEY,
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
import { getJsonSize } from "./utils/analytics";
import { normalizeOpenApiExternalArgs } from "./utils/openapi-args";
import { normalizeOpenApiStructuredContent } from "./utils/openapi-output";
import { getWidgetVersion } from "./utils/register-widget";
import { resolveToolWidgetRoute } from "./utils/render-widget";
import {
	selectNativeStructuredContent,
	ToolOutputSchemaMismatchError,
	validateStructuredContentAgainstOutputSchema,
} from "./utils/schema";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	startGenericTask,
	type GenericTasksWorkflowBinding,
} from "./generic-task-handoff";
import type { executeTool as executeToolEntry } from "./tool-execution";
import {
	buildWidgetUiMeta,
	connectedCollectionRead,
} from "./tool-execution-preflight";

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
	executeTool: typeof executeToolEntry,
	getReceiptOrigin: (env: ServerContext["env"]) => string,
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
		const { effectiveArgs, responseFields, tediPolicy } =
			prepareHandlerArguments(agent, tool, toolConfig, args, executionId);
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
		const result = await dispatchTool(
			agent,
			tool,
			handler,
			ctx,
			effectiveArgs,
			executeTool,
		);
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
			saveTimings,
			saveLap,
			executeTool,
			getReceiptOrigin,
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

function deferToolIfEligible(
	agent: ServerContext,
	tool: AppTool,
	toolConfig: ToolConfig,
	args: Record<string, unknown>,
	trustLabel: ReturnType<typeof resolveToolTrustLabel>,
	executionId?: string,
	clientSupportsTasks?: boolean,
	expectedPolicyCredential?: SelectedConnectionCredential,
	expectedPolicyProbe?: ToolExecutionContext<ToolConfig>["expectedPolicyProbe"],
	expectedNativePolicyRevalidate?: () => Promise<boolean>,
) {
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
		return {
			genericTaskOrgId,
			taskResult: startGenericTask(
				agent,
				tool,
				args,
				asyncConfig,
				genericTaskOrgId,
				genericTasksWorkflow,
				trustLabel,
			),
		};
	}
	return { genericTaskOrgId, taskResult: undefined };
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
	if (toolConfig.transport === "external" && tool.schemaSource === "openapi") {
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
		readResponseFields(effectiveArgs, workRead !== undefined) ??
		(workDetail === "full" ||
		(workDetail === undefined && (cliFullRead || embeddedWorkList))
			? undefined
			: workRead &&
				workReadFields(workRead, toolConfig.endpoint, effectiveArgs));
	return { effectiveArgs, responseFields, tediPolicy };
}

function dispatchTool(
	agent: ServerContext,
	tool: AppTool,
	handler: ServerContext["toolHandler"],
	ctx: ToolExecutionContext<ToolConfig>,
	effectiveArgs: Record<string, unknown>,
	executeTool: typeof executeToolEntry,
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
	return handler.execute(effectiveArgs, ctx);
}

async function shapeToolResult(input: {
	agent: ServerContext;
	tool: AppTool;
	handler: ServerContext["toolHandler"];
	ctx: ToolExecutionContext<ToolConfig>;
	args: Record<string, unknown>;
	result: Awaited<ReturnType<typeof dispatchTool>>;
	trustLabel: ReturnType<typeof resolveToolTrustLabel>;
	tediPolicy: ReturnType<typeof prepareHandlerArguments>["tediPolicy"];
	personalDataRedacted: boolean;
	responseFields: ReturnType<typeof prepareHandlerArguments>["responseFields"];
	genericTaskOrgId: string | undefined;
	widgetVersion: string;
	saveTimings: Record<string, number>;
	saveLap: (stage: string) => void;
	executeTool: typeof executeToolEntry;
	getReceiptOrigin: (env: ServerContext["env"]) => string;
}) {
	const {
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
		saveTimings,
		saveLap,
		executeTool,
		getReceiptOrigin,
	} = input;
	const { config: toolConfig, executionId, clientSupportsTasks, signal } = ctx;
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
	// An in-flight call may still hold the closed schema from before the API
	// added task features. Reply in the shape this call advertised, without
	// replaying the routing decision or relaxing validation of its other fields.
	if (
		toolConfig.endpoint === "agentTurnTriage/chooseTool" &&
		toolConfig.transport === "rpc" &&
		result.status < 400 &&
		tool.schemaSource === "orpc" &&
		tool.outputSchema?.additionalProperties === false &&
		tool.outputSchema.properties &&
		!Object.hasOwn(tool.outputSchema.properties, "features") &&
		isRecord(result.data) &&
		Object.hasOwn(result.data, "features")
	) {
		const { features: _features, ...advertisedResult } = result.data;
		result.data = advertisedResult;
	}
	// The single-item CLI projection added an optional checkoutRepository.
	// Calls holding the preceding closed row schema still need their rows.
	if (
		toolConfig.endpoint === "workItems/listAttemptCliProjection" &&
		toolConfig.transport === "rpc" &&
		result.status < 400 &&
		tool.schemaSource === "orpc" &&
		isRecord(result.data) &&
		Array.isArray(result.data.data)
	) {
		const dataSchema = tool.outputSchema?.properties?.data;
		const rowSchema = isRecord(dataSchema) ? dataSchema.items : undefined;
		if (
			isRecord(rowSchema) &&
			rowSchema.additionalProperties === false &&
			isRecord(rowSchema.properties) &&
			!Object.hasOwn(rowSchema.properties, "checkoutRepository")
		) {
			result.data = {
				...result.data,
				data: result.data.data.map((row: unknown) => {
					if (!isRecord(row) || !Object.hasOwn(row, "checkoutRepository"))
						return row;
					const { checkoutRepository: _checkoutRepository, ...rest } = row;
					return rest;
				}),
			};
		}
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

	if (toolConfig.transport === "external" && tool.schemaSource === "openapi") {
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
	const isErrorResult = typeof resultStatus === "number" && resultStatus >= 400;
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
					origin: getReceiptOrigin(agent.env),
					read: async (name, input, endpoint) => {
						const namespaces = agent.appMetadata?.mcpConfig
							?.codeModeNamespaces as Record<string, string> | undefined;
						const namespace = resolveMcpToolNamespace(tool, namespaces);
						const reader = [...agent.loadedTools.values()].find((candidate) => {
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
								resolveMcpToolNamespace(candidate, namespaces) === namespace &&
								(sanitizeToolName(candidate.toolId.split("__").at(-1)!) ===
									name ||
									candidate.config?.endpoint === endpoint)
							);
						});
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
	if (actionReceipt) textContent += `\n\n${renderActionReceipt(actionReceipt)}`;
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
		(toolConfig as unknown as Record<string, unknown>)._emitTaskLinkage === true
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
			typeof toolConfig.endpoint === "string" ? toolConfig.endpoint : undefined;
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
		!tool.outputSchema && actionReceipt && isRecord(evidencedStructuredContent)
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
				typeof task.lastUpdatedAt === "string" ? task.lastUpdatedAt : undefined,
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
				typeof task.lastUpdatedAt === "string" ? task.lastUpdatedAt : undefined,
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
				themeSource === undefined ? selected : sanitizeUntrustedValue(selected),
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
								isRecord(result.data) &&
								(result.data.retryable === false ||
									(toolConfig.transport === "rpc" &&
										isRecord(result.data.data) &&
										result.data.data.retryable === false))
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
			...(collectionRead ? { [READ_COLLECTION_META_KEY]: collectionRead } : {}),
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
			...(errorDetail ? { "tedix/error": errorDetail } : {}),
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
