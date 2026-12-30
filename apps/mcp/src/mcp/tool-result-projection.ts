import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { ActionReceipt } from "@tedix/api-contract/utils/action-receipt";
import { buildCompletionEvidence } from "@tedix/api-contract/utils/completion-evidence";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { sanitizeUntrustedValue } from "@tedix/mcp-shared/content-sanitize";
import { isModernMcpRequest } from "@tedix/mcp-shared/protocol";
import {
	type readResponseFields,
	selectResponseFields,
} from "./field-selection";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import { truncateTextContent } from "./handler-content";
import {
	OS_GADGET_RUN_ENDPOINT,
	OS_GADGET_TASK_PREFIX,
} from "./os-gadget-task-identity";
import { readProjection, shapeCompactList } from "./read-detail";
import type { AppTool, ServerContext } from "./server-context";
import { buildWidgetUiMeta } from "./tool-execution-preflight";
import { maskResultText, maskResultValue } from "./tool-result-masking";
import { getJsonSize } from "./utils/analytics";
import { resolveToolWidgetRoute } from "./utils/render-widget";
import { selectNativeStructuredContent } from "./utils/schema";

export function buildStructuredWidgetMetadata(
	agent: ServerContext,
	tediLayoutSpec: Record<string, unknown> | undefined,
) {
	// Widget-only metadata — not included in text content (model context).
	const utmParams = agent.appCapabilities?.externalCta?.utmParams;
	// Detail template URI for host modal views (requestModal({ template })).
	const detailTemplateUri = agent.appSlug
		? `ui://widgets/apps-sdk/${agent.appSlug}/r/item-detail.html`
		: undefined;
	return {
		...(tediLayoutSpec ? { layoutSpec: tediLayoutSpec } : {}),
		appCapabilities: agent.appCapabilities,
		...(utmParams ? { _utmParams: utmParams } : {}),
		...(detailTemplateUri ? { _detailTemplate: detailTemplateUri } : {}),
	};
}

export function normalizeToolStructuredContent(
	{
		tool,
		result,
		isErrorResult,
		annotations,
		outcome,
		actionReceipt,
		structuredContent,
	}: {
		tool: AppTool;
		result: RpcToolResult;
		isErrorResult: boolean;
		annotations: ReturnType<typeof resolveToolAnnotations>;
		outcome: ReturnType<typeof buildCompletionEvidence>;
		actionReceipt: ActionReceipt | null;
		structuredContent: unknown;
	},
	structuredMetadata: ReturnType<typeof buildStructuredWidgetMetadata>,
) {
	if (tool.outputSchema || !isRecord(structuredContent)) {
		return structuredContent;
	}
	const projected = { ...structuredContent, ...structuredMetadata };
	const evidenced =
		!isErrorResult &&
		(annotations?.readOnlyHint !== true ||
			annotations.destructiveHint === true) &&
		result.providerConfirmation
			? {
					...projected,
					completionEvidence: buildCompletionEvidence({
						operation: tool.toolId,
						result: projected,
						retryKey: tool.toolId,
						providerConfirmation: result.providerConfirmation,
					}),
				}
			: projected;
	if (!actionReceipt) return evidenced;
	return {
		...evidenced,
		actionReceipt,
		completionEvidence: {
			...outcome,
			target: actionReceipt.url,
			providerConfirmation: actionReceipt.verified
				? `Read back at ${actionReceipt.checkedAt}`
				: "unknown",
			unsupportedClaims: actionReceipt.verified
				? outcome.unsupportedClaims
				: [...outcome.unsupportedClaims, "the requested effect is verified"],
			instruction:
				"Use actionReceipt for the final receipt. Never claim a verified effect when verified is false.",
		},
	};
}

export function projectToolTaskMarker(
	{
		ctx: { config, executionId, clientSupportsTasks },
		result,
		isErrorResult,
		upstreamTaskMarker,
	}: {
		ctx: ToolExecutionContext<ToolConfig>;
		result: RpcToolResult;
		isErrorResult: boolean;
		upstreamTaskMarker: NonNullable<RpcToolResult["upstreamTask"]> | null;
	},
	structuredContent: unknown,
) {
	if (isErrorResult || executionId || clientSupportsTasks !== true) {
		return upstreamTaskMarker;
	}

	const task = isRecord(structuredContent) ? structuredContent.task : undefined;
	const aggregateTediId = (config as unknown as Record<string, unknown>)
		._aggregateTediId;
	if (
		isRecord(task) &&
		typeof task.id === "string" &&
		((config.endpoint === "memoryGraph/graph/maintenance" &&
			task.id.startsWith("graph-gds-") &&
			(task.status === "queued" ||
				task.status === "running" ||
				task.status === "cancel_requested")) ||
			(typeof aggregateTediId === "string" &&
				aggregateTediId &&
				task.id.startsWith(`tedi:${aggregateTediId}:`) &&
				task.pollWith === "tasks/get"))
	) {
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
	}

	// The handler only supplies the OS gadget marker after persisting its routing row.
	if (
		config.endpoint === OS_GADGET_RUN_ENDPOINT &&
		result.osGadgetTask?.taskId.startsWith(OS_GADGET_TASK_PREFIX)
	) {
		return result.osGadgetTask;
	}
	return upstreamTaskMarker;
}

export function resolveToolResultWidget(
	agent: ServerContext,
	tool: AppTool,
	widgetVersion: string,
) {
	const outputTemplate =
		agent.toolOutputTemplates.get(tool.toolId) ??
		(tool.outputTemplate
			? `${tool.outputTemplate}?v=${widgetVersion}`
			: undefined);
	const widgetRoute = (
		resolveToolWidgetRoute(tool) ??
		tool.widgetRoute ??
		tool.toolId
	).replace(/^\//, "");
	// Resource URIs are version-agnostic to avoid stale-hash mismatches.
	const mcpAppResourceUri = `ui://widgets/mcp-app/${agent.appSlug}/${widgetRoute}.html`;
	return {
		outputTemplate,
		ui: {
			...buildWidgetUiMeta(agent, mcpAppResourceUri),
			toolPrefix: tool.toolId.includes("__")
				? tool.toolId.slice(0, tool.toolId.lastIndexOf("__") + 2)
				: "",
		},
	};
}

export function projectToolResultContent(
	{
		agent,
		tool,
		ctx: { executionId },
		isErrorResult,
		themeSource,
		personalDataRedacted,
		responseFields,
		textContent,
	}: {
		agent: ServerContext;
		tool: AppTool;
		ctx: ToolExecutionContext<ToolConfig>;
		isErrorResult: boolean;
		themeSource: string | undefined;
		personalDataRedacted: boolean;
		responseFields: ReturnType<typeof readResponseFields>;
		textContent: string;
	},
	structuredContent: unknown,
) {
	// Mask again after adding metadata and evidence to the structured result.
	const fullContent = maskResultValue(structuredContent, personalDataRedacted);
	let selectedContent = fullContent;
	let fieldSelection:
		| { responseBytesBefore: number; responseBytesAfter: number }
		| undefined;
	const modernNative = !executionId && isModernMcpRequest(agent.requestMeta);
	if (!isErrorResult && (responseFields !== undefined || modernNative)) {
		const projected =
			responseFields === undefined
				? fullContent
				: shapeCompactList(
						tool,
						responseFields,
						selectResponseFields(fullContent, responseFields),
					);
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
		if (fieldSelection || selected !== fullContent) {
			textContent = JSON.stringify(
				themeSource === undefined ? selected : sanitizeUntrustedValue(selected),
			);
			if (responseFields === readProjection(tool)?.fields && responseFields)
				textContent = truncateTextContent(textContent);
		}
	}
	return {
		selectedContent,
		fieldSelection,
		// The text can also contain the rendered receipt.
		textContent: maskResultText(textContent, personalDataRedacted),
	};
}
