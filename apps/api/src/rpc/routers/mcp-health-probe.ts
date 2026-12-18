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
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_SERVER_INFO_META_KEY,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import {
	FirstPartyMcpError,
	withFirstPartyMcp,
} from "../../lib/first-party-mcp";

interface McpJsonRpcResponse {
	result?: unknown;
	error?: { message: string; code?: number; data?: unknown };
}

interface McpTool {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
}

interface McpResource {
	uri: string;
	name?: string;
}

interface McpResourceTemplate {
	uriTemplate: string;
	name?: string;
}

interface HealthCheckOptions {
	expectedTools?: string[];
	forceCodeMode?: boolean;
	resourceUri?: string;
	missingResourceUri?: string;
	tasksExtension?: "absent" | "present" | "ignore";
}

export interface CheckResult {
	name: string;
	passed: boolean;
	detail: string;
	durationMs: number;
	data?: Record<string, unknown>;
}

async function runCheck(
	name: string,
	fn: () => Promise<
		string | { detail: string; data?: Record<string, unknown> }
	>,
): Promise<CheckResult> {
	const start = Date.now();
	try {
		const result = await fn();
		if (typeof result === "string") {
			return {
				name,
				passed: true,
				detail: result,
				durationMs: Date.now() - start,
			};
		}
		return {
			name,
			passed: true,
			detail: result.detail,
			data: result.data,
			durationMs: Date.now() - start,
		};
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return { name, passed: false, detail: msg, durationMs: Date.now() - start };
	}
}

function hasCacheHint(result: unknown): result is {
	ttlMs: number;
	cacheScope: "private" | "public";
} {
	if (!result || typeof result !== "object") return false;
	const record = result as Record<string, unknown>;
	return (
		typeof record.ttlMs === "number" &&
		(record.cacheScope === "private" || record.cacheScope === "public")
	);
}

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

async function runProtocolChecks(
	results: CheckResult[],
	rpc: (
		method: string,
		params?: Record<string, unknown>,
	) => Promise<McpJsonRpcResponse>,
	discovered: unknown,
	mcpHost: string,
	options: HealthCheckOptions,
): Promise<void> {
	let tools: McpTool[] = [];
	let discoveredCapabilities: Record<string, unknown> | undefined;

	results.push(
		await runCheck("server-discover", async () => {
			// The pinned connect already required a 2026-07-28 `resultType:
			// "complete"` discover result that advertises the revision.
			if (!discovered || typeof discovered !== "object") {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "server/discover result was not retained",
				});
			}
			const result = discovered as Record<string, unknown>;
			const supportedVersions = Array.isArray(result.supportedVersions)
				? result.supportedVersions
				: [];
			if (!supportedVersions.includes(MCP_MODERN_PROTOCOL_VERSION)) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: `server/discover does not advertise ${MCP_MODERN_PROTOCOL_VERSION}`,
				});
			}
			discoveredCapabilities =
				result.capabilities && typeof result.capabilities === "object"
					? (result.capabilities as Record<string, unknown>)
					: {};
			return {
				detail: `${supportedVersions.length} protocol versions advertised`,
				data: {
					supportedVersions,
					serverInfo: (result._meta as Record<string, unknown> | undefined)?.[
						MCP_SERVER_INFO_META_KEY
					],
					capabilities: discoveredCapabilities,
				},
			};
		}),
	);

	results.push(
		await runCheck("tasks-extension", async () => {
			const expectation = options.tasksExtension ?? "absent";
			if (expectation === "ignore") {
				return "tasks extension advertisement ignored";
			}

			const extensions =
				discoveredCapabilities?.extensions &&
				typeof discoveredCapabilities.extensions === "object"
					? (discoveredCapabilities.extensions as Record<string, unknown>)
					: {};
			const advertised = extensions[MCP_TASKS_EXTENSION] !== undefined;

			if (expectation === "present" && !advertised) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "server/discover does not advertise MCP Tasks",
				});
			}
			if (expectation === "absent" && advertised) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message:
						"server/discover advertises MCP Tasks on a surface this probe expected to have no mounted Tasks handlers",
				});
			}
			return advertised
				? "MCP Tasks extension advertised"
				: "MCP Tasks extension not advertised";
		}),
	);
	// 2. List tools
	results.push(
		await runCheck("list-tools", async () => {
			const data = await rpc("tools/list");
			if (data.error)
				throw baseErrorConstructors.BAD_GATEWAY({
					message: data.error.message,
				});
			const res = data.result as { tools?: McpTool[] };
			tools = res?.tools ?? [];
			if (tools.length === 0)
				throw baseErrorConstructors.BAD_GATEWAY({ message: "No tools found" });
			if (!hasCacheHint(data.result)) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "tools/list result is missing ttlMs/cacheScope",
				});
			}
			return {
				detail: `${tools.length} tools available`,
				data: { toolCount: tools.length },
			};
		}),
	);

	// 3. List resources
	results.push(
		await runCheck("list-resources", async () => {
			const data = await rpc("resources/list");
			if (data.error) return "resources not supported (OK for some servers)";
			if (!hasCacheHint(data.result)) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "resources/list result is missing ttlMs/cacheScope",
				});
			}
			const res = data.result as { resources?: McpResource[] };
			return `${res?.resources?.length ?? 0} resources`;
		}),
	);

	// 4. Validate tool schemas
	results.push(
		await runCheck("tool-schemas-valid", async () => {
			const invalid: string[] = [];
			for (const tool of tools) {
				if (!tool.inputSchema || typeof tool.inputSchema !== "object") {
					invalid.push(tool.name);
				}
			}
			if (invalid.length > 0) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: `${invalid.length} tools have invalid schemas: ${invalid.slice(0, 5).join(", ")}`,
				});
			}
			return `all ${tools.length} tool schemas valid`;
		}),
	);

	// 5. Check expected tools (if provided)
	if (options.expectedTools && options.expectedTools.length > 0) {
		results.push(
			await runCheck("expected-tools-present", async () => {
				const toolNames = tools.map((t) => t.name);
				const missing =
					options.expectedTools?.filter((e) => !toolNames.includes(e)) ?? [];
				if (missing.length > 0) {
					throw baseErrorConstructors.BAD_GATEWAY({
						message: `Missing tools: ${missing.join(", ")}`,
					});
				}
				return `all ${options.expectedTools?.length ?? 0} expected tools present`;
			}),
		);
	}

	results.push(
		await runCheck("list-resource-templates", async () => {
			const data = await rpc("resources/templates/list");
			if (data.error)
				throw baseErrorConstructors.BAD_GATEWAY({
					message: data.error.message,
				});
			if (!hasCacheHint(data.result)) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message:
						"resources/templates/list result is missing ttlMs/cacheScope",
				});
			}
			const res = data.result as {
				resourceTemplates?: McpResourceTemplate[];
			};
			return {
				detail: `${res.resourceTemplates?.length ?? 0} resource templates`,
				data: {
					resourceTemplates: (res.resourceTemplates ?? []).map(
						(t) => t.uriTemplate,
					),
				},
			};
		}),
	);

	const resourceUri = options.resourceUri;
	if (resourceUri) {
		results.push(
			await runCheck("read-resource", async () => {
				const data = await rpc("resources/read", { uri: resourceUri });
				if (data.error)
					throw baseErrorConstructors.BAD_GATEWAY({
						message: data.error.message,
					});
				if (!hasCacheHint(data.result)) {
					throw baseErrorConstructors.BAD_GATEWAY({
						message: "resources/read result is missing ttlMs/cacheScope",
					});
				}
				const res = data.result as { contents?: unknown[] };
				if (!Array.isArray(res.contents) || res.contents.length === 0) {
					throw baseErrorConstructors.BAD_GATEWAY({
						message: "resources/read returned no contents",
					});
				}
				return `read ${resourceUri}`;
			}),
		);
	}

	const missingResourceUri =
		options.missingResourceUri ??
		`ui://widgets/mcp-app/${mcpHost.split(".")[0]}/missing-protocol-probe.txt`;
	results.push(
		await runCheck("missing-resource-error", async () => {
			const data = await rpc("resources/read", {
				uri: missingResourceUri,
			});
			if (data.error?.code !== -32602) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: `expected -32602 for missing resource, got ${data.error?.code ?? "success"}`,
				});
			}
			return {
				detail: "missing resources fail with JSON-RPC InvalidParams",
				data: { uri: missingResourceUri, error: data.error },
			};
		}),
	);
	// 6. Server info
	results.push(
		await runCheck(
			"server-info",
			async () => `modern ${MCP_MODERN_PROTOCOL_VERSION} probe successful`,
		),
	);
}
