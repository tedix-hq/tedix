import { isRecord } from "@tedix/api-contract/utils/is-record";
import { collectBoundedMcpList } from "@tedix/mcp-shared/bounded-list";
import { buildMcpParamHeaders } from "@tedix/mcp-shared/mcp-param-headers";
import { isHeaderMismatch } from "./mcp-bridge-errors";
import type { McpBridgeProps, McpToolCallParams } from "./mcp-bridge-types";
import {
	parseToolResult,
	type PostMcpJsonRpc,
	unwrapJsonRpcResult,
} from "./mcp-bridge-wire";
import { unwrapMcpResponseBody } from "./mcp-response-reader";

const MCP_BRIDGE_TOOL_LIST_MAX_PAGES = 5;
const MCP_PARAM_SCHEMA_LIMIT = 500;

/**
 * Tool input schemas learned from a HeaderMismatch rejection, scoped to the
 * server, tool and trusted caller context used for tools/list.
 */
const mcpParamSchemas = new Map<string, Record<string, unknown>>();

export async function loadMcpToolsList(postJsonRpc: PostMcpJsonRpc) {
	const listed = await collectBoundedMcpList<unknown>(
		async (cursor) => {
			const { text, contentType } = await postJsonRpc({
				jsonrpc: "2.0" as const,
				id: crypto.randomUUID(),
				method: "tools/list",
				params: cursor === undefined ? {} : { cursor },
			});
			const result = unwrapJsonRpcResult(text, contentType);
			const record = isRecord(result) ? result : {};
			return {
				items: Array.isArray(record.tools) ? record.tools : [],
				nextCursor: record.nextCursor,
			};
		},
		{ maxPages: MCP_BRIDGE_TOOL_LIST_MAX_PAGES },
	);
	return listed.truncated ? null : listed.items;
}

async function loadParamSchema(postJsonRpc: PostMcpJsonRpc, name: string) {
	let cursor: unknown;
	for (let page = 0; page < MCP_BRIDGE_TOOL_LIST_MAX_PAGES; page++) {
		const { text, contentType } = await postJsonRpc({
			jsonrpc: "2.0" as const,
			id: crypto.randomUUID(),
			method: "tools/list",
			params: cursor ? { cursor } : {},
		});
		const listed = parseToolResult(unwrapMcpResponseBody(text, contentType));
		const record = isRecord(listed) ? listed : {};
		const tools = Array.isArray(record.tools) ? record.tools : [];
		const tool = tools.find(
			(entry): entry is Record<string, unknown> =>
				isRecord(entry) && entry.name === name,
		);
		if (tool && isRecord(tool.inputSchema)) return tool.inputSchema;
		cursor = record.nextCursor;
		if (!cursor) return undefined;
	}
	return undefined;
}

/** Mirror schema-bound arguments into headers (SEP-2243). */
export async function callWithParamHeaders({
	postJsonRpc,
	url,
	props,
	params,
	name,
}: {
	postJsonRpc: PostMcpJsonRpc;
	url: string;
	props: McpBridgeProps;
	params: McpToolCallParams;
	name: string;
}) {
	const toolArgs = isRecord(params.arguments) ? params.arguments : {};
	const key = JSON.stringify([
		url,
		name,
		props.orgId,
		props.tediId,
		props.startedBy ?? null,
		props.runId,
		props.skillId,
		props.workItemId ?? null,
		props.executionEpoch,
		props.serviceToken,
	]);
	const call = (schema?: Record<string, unknown>) =>
		postJsonRpc(
			{
				jsonrpc: "2.0" as const,
				id: crypto.randomUUID(),
				method: "tools/call",
				params: { ...params, name },
			},
			{ paramHeaders: schema ? buildMcpParamHeaders(schema, toolArgs) : {} },
		);
	try {
		return await call(mcpParamSchemas.get(key));
	} catch (error) {
		if (!isHeaderMismatch(error)) throw error;
		mcpParamSchemas.delete(key);
		// HeaderMismatch rejects before dispatch. Refresh once, without stale
		// parameter headers on tools/list, and never replay other failures.
		const schema = await loadParamSchema(postJsonRpc, name);
		if (!schema) throw error;
		if (mcpParamSchemas.size >= MCP_PARAM_SCHEMA_LIMIT) mcpParamSchemas.clear();
		mcpParamSchemas.set(key, schema);
		return await call(schema);
	}
}
