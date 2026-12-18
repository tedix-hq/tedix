import { isRecord } from "@tedix/api-contract/utils/is-record";
import { buildCompletionEvidence } from "@tedix/api-contract/schemas/execution-evidence";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	ACTION_RECEIPT_META_KEY,
	type ActionReceipt,
} from "@tedix/api-contract/utils/action-receipt";
import {
	sanitizeUntrustedValue,
	TOOL_TRUST_META_KEY,
	type resolveToolTrustLabel,
} from "@tedix/mcp-shared/content-sanitize";
import { isModernMcpRequest } from "@tedix/mcp-shared/protocol";
import { CREDENTIAL_MISSING_META_KEY } from "@tedix/mcp-shared/tool-result";
import {
	READ_COLLECTION_META_KEY,
	READ_OBSERVATION_META_KEY,
} from "@tedix/mcp-shared/read-observation-receipt";
import { CONNECTED_CREDENTIAL_META_KEY } from "./codemode-results";
import {
	type readResponseFields,
	selectResponseFields,
} from "./field-selection";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import {
	OS_GADGET_RUN_ENDPOINT,
	OS_GADGET_TASK_PREFIX,
} from "./os-gadget-task";
import type { AppTool, ServerContext } from "./server-context";
import {
	buildWidgetUiMeta,
	type connectedCollectionRead,
} from "./tool-execution-preflight";
import {
	maskResultText,
	maskResultValue,
	personalDataRedactionMeta,
} from "./tool-result-masking";
import type { OpenAiWidgetMeta } from "./types";
import { getJsonSize } from "./utils/analytics";
import { resolveToolWidgetRoute } from "./utils/render-widget";
import { selectNativeStructuredContent } from "./utils/schema";

export function buildToolResultEnvelope(input: {
	agent: ServerContext;
	tool: AppTool;
	ctx: ToolExecutionContext<ToolConfig>;
	result: RpcToolResult;
	resultStatus: unknown;
	isErrorResult: boolean;
	upstreamTaskMarker: NonNullable<RpcToolResult["upstreamTask"]> | null;
	annotations: ReturnType<typeof resolveToolAnnotations>;
	outcome: ReturnType<typeof buildCompletionEvidence>;
	actionReceipt: ActionReceipt | null;
	collectionRead: ReturnType<typeof connectedCollectionRead>;
	homeAckText: string | null;
	structuredContent: unknown;
	textContent: string;
	themeSource: string | undefined;
	tediLayoutSpec: Record<string, unknown> | undefined;
	trustLabel: ReturnType<typeof resolveToolTrustLabel>;
	personalDataRedacted: boolean;
	responseFields: ReturnType<typeof readResponseFields>;
	widgetVersion: string;
	finishTiming: () => void;
}) {
	const {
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
		themeSource,
		tediLayoutSpec,
		trustLabel,
		personalDataRedacted,
		responseFields,
		widgetVersion,
		finishTiming,
	} = input;
	let { textContent } = input;
	const { config: toolConfig, executionId, clientSupportsTasks } = ctx;
	// Widget-only metadata — not included in text content (model context)
	const utmParams = agent.appCapabilities?.externalCta?.utmParams;
	// Detail template URI for host modal views (requestModal({ template }))
	const detailTemplateUri = agent.appSlug
		? `ui://widgets/apps-sdk/${agent.appSlug}/r/item-detail.html`
		: undefined;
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
	const fullContent = maskResultValue(
		fullStructuredContent,
		personalDataRedacted,
	);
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
	textContent = maskResultText(textContent, personalDataRedacted);
	finishTiming();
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
			...personalDataRedactionMeta(personalDataRedacted),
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
