import {
	MCP_RESULT_TYPE_INPUT_REQUIRED,
	type McpInputRequiredResult,
} from "@tedix/mcp-shared/protocol";
import {
	TEDIX_KERNEL_RUN_META_KEY,
	TEDIX_WORK_ITEM_META_KEY,
	TEDIX_TRACE_BUNDLE_META_KEY,
	metaString,
} from "./handler-request-context";
import type { RpcToolResult } from "./handler-types";
import type { UpstreamToolOutcome } from "./upstream-mcp-client";

export function isLegacySseEndpoint(url: string): boolean {
	try {
		return new URL(url).pathname.endsWith("/sse");
	} catch {
		return false;
	}
}

export function buildUpstreamCallMeta(
	traceMeta: Record<string, unknown> | undefined,
	managedTediMeta: Record<string, unknown> | undefined,
) {
	const modernMeta = { ...traceMeta };
	if (managedTediMeta) {
		for (const key of [
			TEDIX_KERNEL_RUN_META_KEY,
			TEDIX_WORK_ITEM_META_KEY,
			TEDIX_TRACE_BUNDLE_META_KEY,
		]) {
			const value = metaString(managedTediMeta, key);
			if (value) modernMeta[key] = value.slice(0, 512);
		}
	}
	return { modernMeta, legacyMeta: traceMeta };
}

export function mapUpstreamCallError(
	upstream: Extract<UpstreamToolOutcome, { ok: false }>,
): RpcToolResult {
	return {
		data: {
			error: upstream.error,
			...(upstream.providerStatus !== undefined
				? { providerStatus: upstream.providerStatus }
				: {}),
			...(upstream.providerCode ? { providerCode: upstream.providerCode } : {}),
			...(upstream.providerReason
				? { providerReason: upstream.providerReason }
				: {}),
			...(upstream.providerStage
				? { providerStage: upstream.providerStage }
				: {}),
			...(upstream.retrySafe !== undefined
				? { retrySafe: upstream.retrySafe }
				: {}),
		},
		status: upstream.status,
	};
}

// The edge could not fulfil the input request. The caller can still resolve
// it; the tool has not executed upstream.
export function mapUpstreamInputRequired(
	mcpToolName: string,
	inputRequired: McpInputRequiredResult,
): RpcToolResult {
	return {
		data: {
			error: `Upstream tool "${mcpToolName}" requires caller-provided input before it will execute (resultType "input_required"); the call was NOT executed. Retry echoing inputResponses + requestState to resolve it.`,
			resultType: MCP_RESULT_TYPE_INPUT_REQUIRED,
			...(inputRequired.inputRequests
				? { inputRequests: inputRequired.inputRequests }
				: {}),
			...(inputRequired.requestState
				? { requestState: inputRequired.requestState }
				: {}),
		},
		status: 428,
	};
}
