import {
	isUntrustedTransport,
	sanitizeUntrustedValue,
	TOOL_TRUST_META_KEY,
	type resolveToolTrustLabel,
} from "@tedix/mcp-shared/content-sanitize";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import { recordSensitiveRead } from "./sensitive-data-latch";
import type { AppTool, ServerContext } from "./server-context";
import type { connectedCollectionRead } from "./tool-execution-preflight";
import type { OpenAiWidgetMeta } from "./types";

export function sanitizeToolResult(
	result: RpcToolResult,
	ctx: ToolExecutionContext<ToolConfig>,
	personalDataRedacted: boolean,
) {
	const { executionId, config: toolConfig } = ctx;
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
	return themeSource;
}

export async function withholdUnlatchedToolResult(input: {
	agent: ServerContext;
	tool: AppTool;
	toolConfig: ToolConfig;
	collectionRead: ReturnType<typeof connectedCollectionRead>;
	readOnly: boolean;
	trustLabel: ReturnType<typeof resolveToolTrustLabel>;
}) {
	const { agent, tool, toolConfig, collectionRead, readOnly, trustLabel } =
		input;
	const untrustedRead = isUntrustedTransport(toolConfig.transport) && readOnly;
	if (await recordSensitiveRead(agent, tool, collectionRead, { untrustedRead }))
		return undefined;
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
}
