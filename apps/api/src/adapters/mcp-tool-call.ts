import type { McpAdapterConfig } from "@tedix/db/schema/adapters";
import { buildMcpHost, callMcpTool } from "../lib/mcp-client";
import type { FetchFn } from "../lib/mcp-client-connect";
import type { AdapterContext } from "./base";

export type McpToolCallResult = {
	content?: Array<{ type: string; text?: string; [key: string]: unknown }>;
	structuredContent?: unknown;
	isError?: boolean;
	_meta?: unknown;
};

const DEFAULT_TIMEOUT = 15000;

export async function callAdapterTool(
	config: McpAdapterConfig,
	name: string,
	args: Record<string, unknown>,
	ctx: AdapterContext,
): Promise<McpToolCallResult> {
	const timeoutMs = config.timeout ?? DEFAULT_TIMEOUT;
	if (ctx.signal?.aborted) {
		throw new Error("MCP call aborted");
	}

	const serviceBindingCall = buildServiceBindingCall(config.auth, ctx.env);
	const result = await callMcpTool(
		serviceBindingCall?.serverUrl ?? config.serverUrl,
		name,
		args,
		{
			timeout: timeoutMs,
			headers: serviceBindingCall?.headers,
			fetchFn: serviceBindingCall?.fetchFn,
		},
	);

	if (!result.success) {
		throw new Error(result.error ?? "MCP tool call failed");
	}

	const rawResult = result.rawResult as McpToolCallResult | undefined;
	if (!rawResult) {
		throw new Error("MCP response missing result");
	}

	if (result.isError || rawResult.isError) {
		const errorText = extractErrorText(rawResult);
		throw new Error(errorText ?? "MCP tool returned error");
	}

	return rawResult;
}

// Route internal tools through the trusted gateway binding so adapters do not
// need to store credentials for the aggregate entry.
function buildServiceBindingCall(
	auth: McpAdapterConfig["auth"],
	adapterEnv: AdapterContext["env"],
):
	| { serverUrl: string; headers: Record<string, string>; fetchFn: FetchFn }
	| undefined {
	if (auth?.type !== "service-binding") return undefined;

	const env = adapterEnv as Partial<
		Pick<Cloudflare.Env, "MCP_SERVICE" | "MCP_URL" | "PLATFORM_SERVICE_TOKEN">
	>;
	if (!env.MCP_SERVICE || !env.MCP_URL) {
		throw new Error(
			"MCP_SERVICE binding or MCP_URL not available for service-binding MCP auth",
		);
	}

	return {
		serverUrl: `${env.MCP_URL}/mcp`,
		fetchFn: env.MCP_SERVICE.fetch.bind(env.MCP_SERVICE),
		headers: {
			"X-Service-Binding": "true",
			"X-Tedix-Org-Id": auth.organizationId,
			"X-Tedix-Host": buildMcpHost(auth.mcpSlug, env.MCP_URL),
			...(env.PLATFORM_SERVICE_TOKEN
				? { Authorization: `Bearer ${env.PLATFORM_SERVICE_TOKEN}` }
				: {}),
		},
	};
}

function extractErrorText(result: McpToolCallResult): string | null {
	if (!Array.isArray(result.content)) return null;
	for (const item of result.content) {
		if (item.type === "text" && typeof item.text === "string") {
			const text = item.text.trim();
			if (text) return text;
		}
	}
	return null;
}
