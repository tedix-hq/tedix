import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	ACTION_RECEIPT_META_KEY,
	type ActionReceipt,
} from "@tedix/api-contract/utils/action-receipt";
import type { buildCompletionEvidence } from "@tedix/api-contract/utils/completion-evidence";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	TOOL_TRUST_META_KEY,
	type resolveToolTrustLabel,
} from "@tedix/mcp-shared/content-sanitize";
import {
	READ_COLLECTION_META_KEY,
	READ_OBSERVATION_META_KEY,
} from "@tedix/mcp-shared/read-observation-receipt";
import {
	CMS_DRAFT_PREVIEW_META_KEY,
	CMS_DRAFT_PREVIEW_SITE_META_KEY,
	CREDENTIAL_MISSING_META_KEY,
} from "@tedix/mcp-shared/tool-result";
import { cmsDraftPreviewSite } from "./cms-draft-preview";
import { CONNECTED_CREDENTIAL_META_KEY } from "./codemode-results";
import type { readResponseFields } from "./field-selection";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import type { AppTool, ServerContext } from "./server-context";
import type { connectedCollectionRead } from "./tool-execution-preflight";
import { personalDataRedactionMeta } from "./tool-result-masking";
import {
	buildStructuredWidgetMetadata,
	normalizeToolStructuredContent,
	projectToolResultContent,
	projectToolTaskMarker,
	resolveToolResultWidget,
} from "./tool-result-projection";
import type { OpenAiWidgetMeta } from "./types";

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
		actionReceipt,
		collectionRead,
		homeAckText,
		tediLayoutSpec,
		trustLabel,
		personalDataRedacted,
		widgetVersion,
		finishTiming,
	} = input;
	const { config: toolConfig } = ctx;
	const cmsPreview = cmsDraftPreviewSite(agent.env, toolConfig);
	const structuredMetadata = buildStructuredWidgetMetadata(
		agent,
		tediLayoutSpec,
	);
	const fullStructuredContent = normalizeToolStructuredContent(
		input,
		structuredMetadata,
	);
	const taskMarker = projectToolTaskMarker(input, fullStructuredContent);
	const { outputTemplate, ui } = resolveToolResultWidget(
		agent,
		tool,
		widgetVersion,
	);
	const { selectedContent, fieldSelection, textContent } =
		projectToolResultContent(input, fullStructuredContent);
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
			...(cmsPreview && { [CMS_DRAFT_PREVIEW_SITE_META_KEY]: cmsPreview }),
			...(result.draftPreview && {
				[CMS_DRAFT_PREVIEW_META_KEY]: result.draftPreview,
			}),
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
							...(result.upstreamAnswered ? { upstreamAnswered: true } : {}),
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
			...(taskMarker ? { "tedix/genericTask": taskMarker } : {}),
			ui,
		} as OpenAiWidgetMeta,
		tokensUsed: result.tokensUsed,
	};
}
