/**
 * MCP health probe
 *
 * Connects to an app's MCP server and runs deterministic health checks:
 * connectivity, tool listing, schema validation, expected tools.
 *
 * One SDK v2 client pinned to 2026-07-28 per probe: the connect runs
 * `server/discover`, and every result is validated against the revision's wire
 * schemas (resultType, SEP-2549 freshness hints) before a check inspects it.
 * No LLM needed.
 */
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import {
	FirstPartyMcpError,
	withFirstPartyMcp,
} from "../../lib/first-party-mcp";
import {
	type CheckResult,
	type HealthCheckOptions,
	type McpJsonRpcResponse,
	runProtocolChecks,
} from "./mcp-health-protocol-checks";

export type { CheckResult } from "./mcp-health-protocol-checks";

export async function runHealthChecks(
	mcpUrl: string,
	mcpHost: string,
	options: HealthCheckOptions = {},
	fetcher?: Fetcher,
	authHeaders?: Record<string, string>,
): Promise<CheckResult[]> {
	const results: CheckResult[] = [];
	const headers: Record<string, string> = {
		"X-Tedix-Host": mcpHost,
		...(options.forceCodeMode ? { "X-Tedix-Code-Mode": "force" } : {}),
		...authHeaders,
	};

	const doFetch = fetcher
		? (url: string, init: RequestInit) => fetcher.fetch(url, init)
		: globalThis.fetch.bind(globalThis);

	const connectStart = Date.now();
	try {
		await withFirstPartyMcp(
			{
				url: mcpUrl,
				fetch: doFetch,
				headers,
				clientName: "tedix-mcp-protocol-probe",
				probe: true,
			},
			async (request, client) => {
				results.push({
					name: "connect",
					passed: true,
					detail: `connected (modern ${MCP_MODERN_PROTOCOL_VERSION}, sessionless)`,
					durationMs: Date.now() - connectStart,
				});
				// A JSON-RPC error is an answer the checks inspect, not a failure.
				const rpc = async (
					method: string,
					params: Record<string, unknown> = {},
				): Promise<McpJsonRpcResponse> => {
					try {
						return { result: await request(method, params) };
					} catch (error) {
						if (error instanceof FirstPartyMcpError && error.rpcError) {
							return { error: error.rpcError };
						}
						throw error;
					}
				};
				await runProtocolChecks(
					results,
					rpc,
					client.getDiscoverResult(),
					mcpHost,
					options,
				);
			},
		);
	} catch (err: unknown) {
		// Only the connect can fail here; every later check catches its own.
		if (results.length === 0) {
			results.push({
				name: "connect",
				passed: false,
				detail: err instanceof Error ? err.message : String(err),
				durationMs: Date.now() - connectStart,
			});
		}
	}
	return results;
}
