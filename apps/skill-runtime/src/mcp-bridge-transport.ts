import { isRecord } from "@tedix/api-contract/utils/is-record";
import { extractMcpTaskId } from "@tedix/mcp-shared/tasks";
import {
	McpToolError,
	stripCodeModeExecutionEnvelope,
	unwrapJsonRpcToolResult,
} from "@tedix/mcp-shared/tool-result";
import {
	McpCodeModeMethodNotFoundError,
	McpUpstreamError,
} from "./mcp-bridge-errors";
import { awaitMcpTaskToTerminal, pendingTurnTaskId } from "./mcp-bridge-tasks";
import { callWithParamHeaders, loadMcpToolsList } from "./mcp-bridge-tools";
import type {
	McpBridgeEnv,
	McpBridgeProps,
	McpToolCallParams,
} from "./mcp-bridge-types";
import {
	buildCodeModeCallSource,
	resolveCodeModeNamespace,
} from "./mcp-bridge-utils";
import { createMcpJsonRpcPost, parseToolResult } from "./mcp-bridge-wire";
import { unwrapMcpResponseBody } from "./mcp-response-reader";

/** Send and decode MCP requests for one authorized workflow call. */
export function createMcpBridgeTransport({
	env,
	props,
	namespace,
	method,
	upstreamMethod,
	resolvedSlug,
	params,
	headers,
	expectedTediRunId,
	recordTask,
}: {
	env: McpBridgeEnv;
	props: McpBridgeProps;
	namespace: string;
	method: string;
	upstreamMethod: string;
	resolvedSlug: string;
	params: McpToolCallParams;
	headers: Record<string, string>;
	expectedTediRunId?: string;
	recordTask: (result: unknown, expectedRunId?: string) => Promise<void>;
}) {
	const url = `https://${resolvedSlug}.${props.mcpBaseHost}/mcp`;
	const postJsonRpc = createMcpJsonRpcPost({
		service: env.MCP_SERVICE,
		url,
		headers,
		namespace,
		method,
	});
	const awaitTaskToTerminal = (
		taskId: string,
		name: string,
		targetUrl?: string,
	) =>
		awaitMcpTaskToTerminal({
			postJsonRpc,
			taskId,
			name,
			targetUrl,
			recordTask,
			expectedTediRunId,
		});

	const retryUnknownAcknowledgement = async (
		invoke: () => Promise<unknown>,
	) => {
		try {
			return await invoke();
		} catch (error) {
			if (
				method !== "run_tedi_turn" ||
				!(
					error instanceof McpToolError ||
					(error instanceof McpUpstreamError && error.status === 500)
				) ||
				!/Tedi run \S+ was dispatched but acknowledgement is unknown\. Read its status or retry with the same client_request_id\./.test(
					error instanceof McpUpstreamError ? error.bodyText : error.message,
				)
			)
				throw error;
			// Both transports carry the same client_request_id: redelivery repairs
			// the queued receipt without creating another model turn.
			return await invoke();
		}
	};

	const invokeToolOnce = async (name: string) => {
		const { text, contentType } = await callWithParamHeaders({
			postJsonRpc,
			url,
			props,
			params,
			name,
		});
		const body = unwrapMcpResponseBody(text, contentType);
		const result = parseToolResult(body);
		// Protocol-native async task (config-driven _asyncTask) → always await.
		if (
			result &&
			typeof result === "object" &&
			(result as { resultType?: unknown }).resultType === "task"
		) {
			const id = extractMcpTaskId(result);
			if (id) return await awaitTaskToTerminal(id, name);
		}
		const unwrapped = unwrapJsonRpcToolResult(body, name);
		await recordTask(unwrapped, expectedTediRunId);
		// Pending tedi turn → await its run task (its completed result inlines
		// the assistant content); settled turns fall through unchanged.
		const pendingId = pendingTurnTaskId(result, unwrapped);
		if (pendingId) return await awaitTaskToTerminal(pendingId, name);
		return unwrapped;
	};
	const invokeTool = (name: string) =>
		retryUnknownAcknowledgement(() => invokeToolOnce(name));

	// Code Mode apps expose only `code`. Call the already authorized tool
	// under its gateway namespace on the aggregate.
	const invokeViaCodeModeOnce = async (
		gatewaySlug: string,
		namespaceOverride?: string,
	) => {
		const aggUrl = `https://${gatewaySlug}.${props.mcpBaseHost}/mcp`;
		const codeModeNamespace =
			namespaceOverride ??
			resolveCodeModeNamespace(namespace, props.tediNamespace);
		const wrapper = buildCodeModeCallSource(
			codeModeNamespace,
			upstreamMethod,
			params.arguments,
		);
		const { text, contentType } = await postJsonRpc(
			{
				jsonrpc: "2.0" as const,
				id: crypto.randomUUID(),
				method: "tools/call",
				params: {
					name: "code",
					arguments: { code: wrapper },
					_meta: params._meta,
				},
			},
			{ targetUrl: aggUrl },
		);
		const body = unwrapMcpResponseBody(text, contentType);
		let envelope: unknown;
		try {
			envelope = JSON.parse(body);
		} catch {
			// Leave non-JSON tool responses to the shared result normalizer.
		}
		if (
			isRecord(envelope) &&
			envelope.jsonrpc === "2.0" &&
			isRecord(envelope.error) &&
			(envelope.error.code === -32601 ||
				(envelope.error.code === -32602 &&
					envelope.error.message === "Tool code not found"))
		) {
			throw new McpCodeModeMethodNotFoundError(
				`MCP tool error ${envelope.error.code}: ${envelope.error.message ?? "unknown"}`,
			);
		}
		const codeModeResult = stripCodeModeExecutionEnvelope(
			unwrapJsonRpcToolResult(body, `${codeModeNamespace}.${method}`),
		);
		await recordTask(codeModeResult, expectedTediRunId);
		// Poll on the same aggregate that created the task.
		if (
			codeModeResult &&
			typeof codeModeResult === "object" &&
			(codeModeResult as { resultType?: unknown }).resultType === "task"
		) {
			const id = extractMcpTaskId(codeModeResult);
			if (id) {
				return await awaitTaskToTerminal(
					id,
					`${codeModeNamespace}.${method}`,
					aggUrl,
				);
			}
		}
		const pendingId = pendingTurnTaskId(codeModeResult, codeModeResult);
		if (pendingId) {
			return await awaitTaskToTerminal(
				pendingId,
				`${codeModeNamespace}.${method}`,
				aggUrl,
			);
		}
		return codeModeResult;
	};
	const invokeViaCodeMode = (
		gatewaySlug = props.aggregateMcpSlug,
		codeModeNamespace?: string,
	) =>
		retryUnknownAcknowledgement(() =>
			invokeViaCodeModeOnce(gatewaySlug, codeModeNamespace),
		);

	return {
		invokeTool,
		invokeViaCodeMode,
		loadToolsList: () => loadMcpToolsList(postJsonRpc),
	};
}
