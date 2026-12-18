import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { fetchConnectionToken } from "./handler-connection-credentials";
import { resolveServiceBinding } from "./service-binding";
import type { ToolExecutionContext, RpcToolResult } from "./handler-types";
import { connectMcpTransport } from "./mcp-transport-connect";
import { callMcpTransport } from "./mcp-transport-call";
import { shapeMcpTransportResult } from "./mcp-transport-result";

export { resolveServiceBinding };

export async function executeMcpTransport(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	credentials: { fetchConnectionToken: typeof fetchConnectionToken },
): Promise<RpcToolResult> {
	const connection = await connectMcpTransport(input, ctx, config, credentials);
	if (!("kind" in connection)) return connection;
	const { timeout } = connection;

	ctx.signal?.throwIfAborted();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeout);
	const signal = ctx.signal
		? AbortSignal.any([ctx.signal, controller.signal])
		: controller.signal;

	try {
		const called = await callMcpTransport(
			ctx,
			config,
			connection,
			credentials,
			signal,
		);
		if (!("kind" in called)) return called;
		return await shapeMcpTransportResult(
			ctx,
			config,
			connection,
			called.rpcResult,
		);
	} catch (error) {
		ctx.signal?.throwIfAborted();
		if (error instanceof DOMException && error.name === "AbortError") {
			return {
				data: { error: `Upstream MCP server timed out after ${timeout}ms` },
				status: 408,
			};
		}
		const message = error instanceof Error ? error.message : String(error);
		return { data: { error: `MCP proxy failed: ${message}` }, status: 502 };
	} finally {
		clearTimeout(timer);
	}
}
