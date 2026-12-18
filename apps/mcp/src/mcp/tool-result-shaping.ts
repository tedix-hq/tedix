import type { readResponseFields } from "./field-selection";
import {
	workReadProjection,
	workReadSourceOutputSchema,
} from "./work-read-detail";
import { sanitizeToolName } from "@cloudflare/codemode";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-scopes";
import { contentFreeMcpException, createMcpLogger } from "../log";
import {
	parseAdapterScope,
	type AdapterScope,
	type ResultStrategy,
	type ToolConfig,
} from "@tedix/api-contract/schemas/tool-adapter-config";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { buildCompletionEvidence } from "@tedix/api-contract/schemas/execution-evidence";
import {
	verifyAction,
	renderActionReceipt,
} from "@tedix/api-contract/utils/action-receipt";
import { assertCodeModeInnerToolAuthorized } from "./codemode-auth";
import {
	mcpInventoryListChangedKinds,
	publishMcpInventoryListChanged,
} from "../subscription-publisher";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import type { resolveToolTrustLabel } from "@tedix/mcp-shared/content-sanitize";
import { homeQueuedAckText } from "./home-surface";
import { UPSTREAM_TASK_PREFIX } from "./upstream-task-ids";
import type { AppTool, ServerContext } from "./server-context";
import {
	buildEnrichmentRequest,
	invokeTediEnrichment,
} from "./tedi-enrichment";
import { normalizeOpenApiStructuredContent } from "./utils/openapi-output";
import {
	validateStructuredContentAgainstOutputSchema,
	withoutUndeclaredUpstreamFields,
} from "./utils/schema";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { connectedCollectionRead } from "./tool-execution-preflight";
import { buildToolResultEnvelope } from "./tool-result-envelope";
import { maskResultText, maskResultValue } from "./tool-result-masking";
import {
	sanitizeToolResult,
	withholdUnlatchedToolResult,
} from "./tool-result-policy";

const log = createMcpLogger("mcp.tool_execution");

type TediPolicy = {
	enabled?: boolean;
	tediId?: string;
	allowedTools?: string[];
	blockedTools?: string[];
	maxTokens?: number;
	timeoutMs?: number;
};

export type ExecuteToolReadback = (
	agent: ServerContext,
	tool: AppTool,
	args: Record<string, unknown>,
	options: {
		adapterScope: AdapterScope;
		resultStrategy: ResultStrategy;
		executionId?: string;
		signal?: AbortSignal;
	},
) => Promise<{ structuredContent: unknown; isError?: boolean }>;

export async function shapeToolResult(input: {
	agent: ServerContext;
	tool: AppTool;
	handler: ServerContext["toolHandler"];
	ctx: ToolExecutionContext<ToolConfig>;
	args: Record<string, unknown>;
	result: RpcToolResult;
	trustLabel: ReturnType<typeof resolveToolTrustLabel>;
	tediPolicy: TediPolicy | undefined;
	personalDataRedacted: boolean;
	responseFields: ReturnType<typeof readResponseFields>;
	genericTaskOrgId: string | undefined;
	widgetVersion: string;
	finishTiming: () => void;
	saveLap: (stage: string) => void;
	executeTool: ExecuteToolReadback;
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
		finishTiming,
		saveLap,
		executeTool,
		getReceiptOrigin,
	} = input;
	const { config: toolConfig, executionId, clientSupportsTasks, signal } = ctx;
	const themeSource = sanitizeToolResult(result, ctx, personalDataRedacted);
	// Mask before building the enrichment input; the final response is masked again.
	if (personalDataRedacted) result.data = maskResultValue(result.data, true);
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
							authType: agent.callerIdentity.authType,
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
			structuredContent = maskResultValue(structuredContent, true);
			textContent = maskResultText(textContent, true);
			if (tediLayoutSpec)
				tediLayoutSpec = maskResultValue(tediLayoutSpec, true) as Record<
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

	if (toolConfig.transport === "mcp" && tool.schemaSource === "mcp") {
		const projected = withoutUndeclaredUpstreamFields(
			tool.outputSchema,
			structuredContent,
		);
		if (projected.dropped.length > 0) {
			structuredContent = projected.structuredContent;
			log.warn("Upstream MCP result has fields its stored schema lacks", {
				event: "tool_execution.output_schema_drift",
				appId: agent.appId,
				toolName: tool.toolId,
				traceId: agent.traceId,
				droppedFields: projected.dropped.slice(0, 20),
			});
		}
	}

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
					useDocumentCommitReceipt: toolConfig.transport === "rpc",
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
	const actionReceipt = verifiedReceipt
		? (maskResultValue(
				verifiedReceipt,
				personalDataRedacted,
			) as typeof verifiedReceipt)
		: verifiedReceipt;
	saveLap("readbackMs");
	if (actionReceipt) textContent += `\n\n${renderActionReceipt(actionReceipt)}`;
	const collectionRead = isErrorResult
		? null
		: connectedCollectionRead(agent, tool);
	if (!isErrorResult) {
		const withheld = await withholdUnlatchedToolResult({
			agent,
			tool,
			toolConfig,
			collectionRead,
			readOnly: annotations?.readOnlyHint === true,
			trustLabel,
		});
		if (withheld) return withheld;
	}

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
	const homeAckText = rawHomeAckText
		? maskResultText(rawHomeAckText, personalDataRedacted)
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

	return buildToolResultEnvelope({
		agent,
		tool,
		ctx,
		result,
		resultStatus,
		isErrorResult,
		upstreamTaskMarker,
		annotations,
		outcome,
		actionReceipt,
		collectionRead,
		homeAckText,
		structuredContent,
		textContent,
		themeSource,
		tediLayoutSpec,
		trustLabel,
		personalDataRedacted,
		responseFields,
		widgetVersion,
		finishTiming,
	});
}
