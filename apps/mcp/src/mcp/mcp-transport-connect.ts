import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { fetchConnectionToken } from "./handler-connection-credentials";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import { resolveMcpTransportAuth } from "./mcp-transport-auth";
import type { McpTransportAuth } from "./mcp-transport-auth-types";
import {
	type McpTransportEndpoint,
	resolveMcpTransportEndpoint,
} from "./mcp-transport-endpoint";
import { readToolConfigExtension } from "./tool-config-extensions";

/** The upstream connection the call and result stages use. */
export type McpTransportConnection = Omit<McpTransportEndpoint, "kind"> &
	Omit<McpTransportAuth, "kind"> & {
		kind: "connected";
		timeout: number;
		params: Record<string, unknown>;
	};

/**
 * Validates the MCP endpoint, applies the organization tool gateway, builds
 * the upstream params and headers, and selects the forwarded credential.
 * Returns an early result when the call must not reach the upstream.
 */
export async function connectMcpTransport(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	credentials: { fetchConnectionToken: typeof fetchConnectionToken },
): Promise<RpcToolResult | McpTransportConnection> {
	const isDev = ctx.env.ENVIRONMENT === "development";
	const timeout = config.timeout ?? 30000;
	const endpoint = await resolveMcpTransportEndpoint(ctx, config, isDev);
	if (!("kind" in endpoint)) return endpoint;

	// Build params (same paramMap logic as other transports)
	let params: Record<string, unknown> = { ...config.staticParams };
	if (config.paramMap) {
		for (const [inputKey, targetKey] of Object.entries(config.paramMap)) {
			const value = input[inputKey];
			if (value !== undefined) params[targetKey] = value;
		}
	} else {
		Object.assign(params, input);
	}

	// NOTE: Do not call enforceContextParams() here. MCP transport proxies
	// params directly to external MCP servers (Tavily, Firecrawl, etc.) which
	// reject unknown fields like appId/tediId via strict schema validation.
	// Cross-scope security is handled by the auth layer (connection tokens are
	// org-scoped) — the upstream server never sees our internal identifiers.
	const aggregateTediRemoteName = readToolConfigExtension(
		config,
		"_aggregateTediRemoteName",
	);
	if (typeof aggregateTediRemoteName === "string") {
		// Dynamic import for the same reason as index.ts: the
		// aggregate-tedis tree builds ~130 Zod→JSON schemas at module
		// scope and must stay off the Worker startup path.
		const { buildTediCodeInvocation } = await import("./aggregate-tedis");
		params = {
			code: buildTediCodeInvocation(aggregateTediRemoteName, params),
		};
	}

	const auth = await resolveMcpTransportAuth(
		ctx,
		config,
		endpoint,
		params,
		credentials,
		isDev,
	);
	if (!("kind" in auth)) return auth;

	const { mcpServerUrl, mcpToolName } = endpoint;
	if (isDev) {
		console.log(
			`[mcp-handler] Proxying to ${mcpServerUrl} tool=${mcpToolName}`,
		);
	}

	return {
		...endpoint,
		...auth,
		kind: "connected",
		timeout,
		params,
	};
}
