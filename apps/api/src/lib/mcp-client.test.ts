import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { MCP_LIST_MAX_PAGES } from "@tedix/mcp-shared/bounded-list";
import {
	callMcpTool,
	connectMcpServer,
	listMcpToolsForDrift,
	requestMcpMethod,
	resetMcpEraCache,
} from "./mcp-client";

it("reads all catalog drift pages through a session-based Streamable HTTP server", async () => {
	const calls: string[] = [];
	const protocolVersion = "2025-06-18";
	const sessionId = "catalog-test-session";
	const schema = { type: "object" };
	const firstTool = { name: "list_entries", inputSchema: schema };
	const secondTool = { name: "read_entry", inputSchema: schema };
	const fetchFn = async (_url: string, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		if (init?.method === "DELETE") {
			calls.push("DELETE");
			expect(headers.get("Mcp-Session-Id")).toBe(sessionId);
			expect(headers.get("MCP-Protocol-Version")).toBe(protocolVersion);
			return new Response(null, { status: 204 });
		}
		const { id, method, params } = JSON.parse(String(init?.body));
		calls.push(method);
		expect(headers.get("Accept")).toBe("application/json, text/event-stream");
		const reply = (result: object) => ({ jsonrpc: "2.0", id, result });

		switch (method) {
			case "server/discover":
				return new Response(null, { status: 406 });
			case "initialize":
				expect(headers.get("Mcp-Session-Id")).toBeNull();
				return Response.json(
					reply({
						protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "fictional-catalog", version: "1.0.0" },
					}),
					{ headers: { "Mcp-Session-Id": sessionId } },
				);
			case "notifications/initialized":
				expect(headers.get("Mcp-Session-Id")).toBe(sessionId);
				expect(headers.get("MCP-Protocol-Version")).toBe(protocolVersion);
				expect(id).toBeUndefined();
				return new Response(null, { status: 202 });
			case "tools/list":
				expect(headers.get("Mcp-Session-Id")).toBe(sessionId);
				expect(headers.get("MCP-Protocol-Version")).toBe(protocolVersion);
				if (params.cursor === "next") {
					return Response.json(reply({ tools: [secondTool] }));
				}
				return new Response(
					`: keep-alive\r\n\r\nevent: message\r\ndata: ${JSON.stringify(
						reply({
							tools: [firstTool],
							nextCursor: "next",
						}),
					)}\r\n\r\n`,
					{ headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
				);
			default:
				throw new Error(`Unexpected MCP method ${method}`);
		}
	};

	await expect(
		listMcpToolsForDrift("https://provider.example/mcp", fetchFn),
	).resolves.toEqual({ kind: "listed", tools: [firstTool, secondTool] });
	expect(calls).toEqual([
		"server/discover",
		"initialize",
		"notifications/initialized",
		"tools/list",
		"tools/list",
		"DELETE",
	]);
});

it("negotiates an older event provider's version when discovery returns HTTP 500", async () => {
	const calls: string[] = [];
	const protocolVersion = "2025-06-18";
	const fetchFn = async (_url: string, init?: RequestInit) => {
		const { id, method } = JSON.parse(String(init?.body));
		calls.push(method);
		switch (method) {
			case "server/discover":
				return new Response(null, { status: 500 });
			case "initialize":
				return Response.json({
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion,
						capabilities: {},
						serverInfo: { name: "event-provider", version: "1.0.0" },
					},
				});
			case "notifications/initialized":
				return new Response(null, { status: 202 });
			case "events/subscribe":
				expect(new Headers(init?.headers).get("MCP-Protocol-Version")).toBe(
					protocolVersion,
				);
				return Response.json({
					jsonrpc: "2.0",
					id,
					result: { id: "subscription" },
				});
			default:
				throw new Error(`Unexpected MCP method ${method}`);
		}
	};

	await expect(
		requestMcpMethod(
			"https://provider.example/mcp",
			"events/subscribe",
			{},
			{
				fetchFn,
			},
		),
	).resolves.toEqual({ result: { id: "subscription" }, protocolVersion });
	expect(calls).toEqual([
		"server/discover",
		"initialize",
		"notifications/initialized",
		"events/subscribe",
	]);
});

// 2026-07-28 results carry `resultType`; cacheable list pages also carry the
// SEP-2549 freshness fields. Older-protocol fixtures send neither.
const MODERN_COMPLETE = { resultType: "complete" } as const;
const MODERN_LIST_PAGE = {
	resultType: "complete",
	ttlMs: 0,
	cacheScope: "private",
} as const;

describe("connectMcpServer", () => {
	beforeEach(() => resetMcpEraCache());
	afterEach(() => resetMcpEraCache());

	it("bounds a hostile server whose tools/list cursor never terminates", async () => {
		let toolPages = 0;
		const fetchFn: typeof fetch = async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				id?: number | string;
				method?: string;
			};
			if (body.method === "server/discover") {
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						supportedVersions: ["2026-07-28"],
						capabilities: { tools: {} },
					},
				});
			}
			if (body.method === "tools/list") {
				toolPages += 1;
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						...MODERN_LIST_PAGE,
						tools: [
							{ name: `tool_${toolPages}`, inputSchema: { type: "object" } },
						],
						nextCursor: `cursor-${toolPages}`,
					},
				});
			}
			return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
		};

		const result = await connectMcpServer("https://hostile.example/mcp", {
			fetchFn,
		});

		expect(result.success).toBe(true);
		expect(toolPages).toBe(MCP_LIST_MAX_PAGES);
		expect(result.serverInfo?.tools).toHaveLength(MCP_LIST_MAX_PAGES);
		// The catalog is known incomplete, and says so: nothing downstream may
		// conclude this server lacks a tool it never got to see.
		expect(result.serverInfo?.listsTruncated.tools).toBe(true);
	});

	it("stops a catalog scan at one overall deadline when every page answers slowly", async () => {
		const timeout = 300;
		let toolPages = 0;
		const fetchFn: typeof fetch = async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				id?: number | string;
				method?: string;
			};
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(resolve, 60);
				init?.signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					reject(init.signal?.reason);
				});
			});
			if (body.method === "server/discover") {
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						supportedVersions: ["2026-07-28"],
						capabilities: { tools: {} },
					},
				});
			}
			toolPages += 1;
			return Response.json({
				jsonrpc: "2.0",
				id: body.id,
				result: {
					...MODERN_LIST_PAGE,
					tools: [
						{ name: `tool_${toolPages}`, inputSchema: { type: "object" } },
					],
					nextCursor: `cursor-${toolPages}`,
				},
			});
		};

		const started = Date.now();
		const result = await connectMcpServer("https://slow.example/mcp", {
			fetchFn,
			timeout,
		});

		expect(result.success).toBe(false);
		expect(result.errorCode).toBe("TIMEOUT");
		expect(Date.now() - started).toBeLessThan(timeout * 2);
		expect(toolPages).toBeLessThan(MCP_LIST_MAX_PAGES);
	});

	it("calls a modern streamable tool with widget client metadata and request-bound headers", async () => {
		const requests: Array<{
			method?: string;
			mcpMethod?: string;
			mcpName?: string;
			host?: string;
		}> = [];
		const fetchFn = async (
			_url: string,
			init?: RequestInit,
		): Promise<Response> => {
			const headers = new Headers(init?.headers);
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				id?: number | string;
				method?: string;
			};
			requests.push({
				method: body.method,
				mcpMethod: headers.get("Mcp-Method") ?? undefined,
				mcpName: headers.get("Mcp-Name") ?? undefined,
				host: headers.get("X-Tedix-Host") ?? undefined,
			});

			if (body.method === "server/discover") {
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						supportedVersions: ["2026-07-28"],
						_meta: {
							"io.modelcontextprotocol/serverInfo": {
								name: "widgets",
								version: "1.0.0",
							},
						},
						capabilities: { tools: {} },
					},
				});
			}

			if (body.method === "tools/call") {
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						...MODERN_COMPLETE,
						content: [{ type: "text", text: "ok" }],
						structuredContent: { rows: [1] },
					},
				});
			}

			return Response.json({
				jsonrpc: "2.0",
				id: body.id,
				error: { code: -32601, message: "Method not found" },
			});
		};

		const result = await callMcpTool(
			"https://mcp.tedix.dev/mcp",
			"search_listings",
			{ q: "chairs" },
			{
				clientName: "tedix-mcp-test-client",
				fetchFn,
				headers: { "X-Tedix-Host": "acme.mcp.tedix.dev" },
			},
		);

		expect(result.success).toBe(true);
		expect(requests.map((request) => request.method)).not.toContain(
			"initialize",
		);
		const toolCall = requests.find(
			(request) => request.method === "tools/call",
		);
		expect(toolCall).toMatchObject({
			mcpMethod: "tools/call",
			mcpName: "search_listings",
			host: "acme.mcp.tedix.dev",
		});
	});

	it("reports an input_required tool result as INPUT_REQUIRED, not success", async () => {
		const fetchFn = async (
			_url: string,
			init?: RequestInit,
		): Promise<Response> => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				id?: number | string;
				method?: string;
			};

			if (body.method === "server/discover") {
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						supportedVersions: ["2026-07-28"],
						_meta: {
							"io.modelcontextprotocol/serverInfo": {
								name: "widgets",
								version: "1.0.0",
							},
						},
						capabilities: { tools: {} },
					},
				});
			}

			if (body.method === "tools/call") {
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						resultType: "input_required",
						requestState: "opaque-state-1",
						inputRequests: { approval: { method: "elicitation/create" } },
						content: [
							{
								type: "text",
								text: 'Approval required for destructive action "delete_listing". Provide a reason and retry with inputResponses + requestState.',
							},
						],
					},
				});
			}

			return Response.json({
				jsonrpc: "2.0",
				id: body.id,
				error: { code: -32601, message: "Method not found" },
			});
		};

		const result = await callMcpTool(
			"https://mcp.tedix.dev/mcp",
			"delete_listing",
			{ id: "listing-1" },
			{ fetchFn },
		);

		expect(result.success).toBe(false);
		expect(result.isError).toBe(true);
		expect(result.errorCode).toBe("INPUT_REQUIRED");
		expect(result.error).toContain("input_required");
		expect(result.error).toContain("delete_listing");
		expect(result.rawResult).toEqual({
			resultType: "input_required",
			requestState: "opaque-state-1",
			inputRequests: { approval: { method: "elicitation/create" } },
		});
	});

	it("reports the protected-resource metadata URL from an auth challenge", async () => {
		const result = await connectMcpServer("https://oauth.example/mcp", {
			fetchFn: async () =>
				new Response("Unauthorized", {
					status: 401,
					headers: {
						"WWW-Authenticate":
							'Bearer resource_metadata="https://oauth.example/.well-known/oauth-protected-resource"',
					},
				}),
		});

		expect(result.errorCode).toBe("AUTH_REQUIRED");
		expect(result.requiresAuth).toBe(true);
		expect(result.authUrl).toBe(
			"https://oauth.example/.well-known/oauth-protected-resource",
		);
	});

	it("rejects a non-HTTP tool endpoint without calling fetch", async () => {
		let fetchCalls = 0;
		const result = await callMcpTool(
			"ftp://mcp.example/mcp",
			"read",
			{},
			{
				fetchFn: async () => {
					fetchCalls += 1;
					return new Response(null, { status: 500 });
				},
			},
		);

		expect(result.success).toBe(false);
		expect(result.errorCode).toBe("INVALID_PROTOCOL");
		expect(fetchCalls).toBe(0);
	});

	it("reports oversized vendor results as a failed test before parsing", async () => {
		const result = await callMcpTool(
			"https://oversized.example/mcp",
			"read",
			{},
			{
				fetchFn: async (_url, init) => {
					const body = JSON.parse(String(init?.body)) as {
						id: number;
						method: string;
					};
					if (body.method === "server/discover")
						return Response.json({
							jsonrpc: "2.0",
							id: body.id,
							result: {
								supportedVersions: ["2026-07-28"],
								capabilities: { tools: {} },
							},
						});
					return new Response(
						new ReadableStream({
							pull(controller) {
								controller.enqueue(new Uint8Array(1024 * 1024));
							},
						}),
						{ headers: { "Content-Type": "application/json" } },
					);
				},
			},
		);
		expect(result.success).toBe(false);
		expect(result.error).toBe("Response too large (limit: 4194304 bytes)");
	});
});
