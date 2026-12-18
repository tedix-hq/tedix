import { readResponseFields, selectResponseFields } from "./field-selection";
import {
	workReadProjection,
	workReadSourceOutputSchema,
} from "./work-read-detail";
import { sanitizeToolName } from "@cloudflare/codemode";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-scopes";
import { isModernMcpRequest } from "@tedix/mcp-shared/protocol";
import { CREDENTIAL_MISSING_META_KEY } from "@tedix/mcp-shared/tool-result";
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
	sanitizeUntrustedValue,
	TOOL_TRUST_META_KEY,
} from "@tedix/mcp-shared/content-sanitize";
import {
	redactPersonalDataText,
	redactPersonalDataValue,
} from "@tedix/mcp-shared/personal-data-redact";
import { homeQueuedAckText } from "./home-surface";
import { recordSensitiveRead } from "./sensitive-data-latch";
import {
	OS_GADGET_RUN_ENDPOINT,
	OS_GADGET_TASK_PREFIX,
} from "./os-gadget-task";
import { UPSTREAM_TASK_PREFIX } from "./upstream-task-ids";
import type { AppTool, ServerContext } from "./server-context";
import {
	buildEnrichmentRequest,
	invokeTediEnrichment,
} from "./tedi-enrichment";
import type { OpenAiWidgetMeta } from "./types";
import { getJsonSize } from "./utils/analytics";
import { normalizeOpenApiStructuredContent } from "./utils/openapi-output";
import { resolveToolWidgetRoute } from "./utils/render-widget";
import {
	selectNativeStructuredContent,
	validateStructuredContentAgainstOutputSchema,
	withoutUndeclaredUpstreamFields,
} from "./utils/schema";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { executeTool as executeToolEntry } from "./tool-execution";
import {
	buildWidgetUiMeta,
	connectedCollectionRead,
} from "./tool-execution-preflight";

export const OUTPUT_TIMING_ENDPOINTS: ReadonlySet<string> = new Set([
	"osWorkspaces/outputs/get",
	"osWorkspaces/outputs/patch",
	"osWorkspaces/outputs/setSheetRange",
]);

const log = createMcpLogger("mcp.tool_execution");

export type TediPolicy = {
	enabled?: boolean;
	tediId?: string;
	allowedTools?: string[];
	blockedTools?: string[];
	maxTokens?: number;
	timeoutMs?: number;
};

export async function shapeToolResult(input: {
	agent: ServerContext;
	tool: AppTool;
	handler: ServerContext["toolHandler"];
	ctx: ToolExecutionContext<ToolConfig>;
	args: Record<string, unknown>;
	result: Awaited<ReturnType<ServerContext["toolHandler"]["execute"]>>;
	trustLabel: ReturnType<typeof resolveToolTrustLabel>;
	tediPolicy: TediPolicy | undefined;
	personalDataRedacted: boolean;
	responseFields: ReturnType<typeof readResponseFields>;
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
	if (OUTPUT_TIMING_ENDPOINTS.has(String(toolConfig.endpoint))) {
		saveLap("finishMs");
		console.info({
			event: "os_output_gateway_timing",
			tool: tool.toolId,
			endpoint: toolConfig.endpoint,
			...(agent.traceId ? { traceId: agent.traceId } : {}),
			...saveTimings,
		});
	}
	const previewCodePoints: string[] = [];
	for (const codePoint of textContent) {
		previewCodePoints.push(codePoint);
		if (previewCodePoints.length === 50) break;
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
			"openai/toolInvocation/invoked": previewCodePoints.join(""),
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
