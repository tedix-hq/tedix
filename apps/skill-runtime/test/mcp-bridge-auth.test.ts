import assert from "node:assert/strict";
import { mock, spyOn, test } from "bun:test";
import type { CapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { awaitReasonTurn } from "../src/reason-core";
import { buildRuntimeRunId } from "@tedix/api-contract/utils/runtime-identity";

function nativeRunForProgram(program: string) {
	const key = program.match(/"client_request_id":"(wftedi_[0-9a-f]{64})"/)?.[1];
	assert.ok(key);
	return buildRuntimeRunId({ tediId: "tedi-1", turnKey: key, surface: "mcp" });
}

mock.module("cloudflare:workers", () => ({
	WorkerEntrypoint: class {},
}));

const {
	callMcpTool,
	CapabilityNotDeclaredError,
	McpNamespaceUnavailableError,
	McpToolLostMidRunError,
} = await import("../src/mcp-bridge");

const manifest: CapabilityManifest = {
	mcp: { notion_tedix: ["notion_search"] },
	network: false,
	rationale: { mode: "off" },
	expectedAnnotations: { destructive: false, readOnly: true },
	grounding: { required: false, minCausalScore: 1, enforce: "warn" },
	schedule: null,
	reliability: null,
	reason: { enabled: false, maxCalls: null },
};

const requests: Request[] = [];
const env = {
	MCP_SERVICE: {
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: "call-1",
					result: { content: [{ type: "text", text: '{"ok":true}' }] },
				}),
				{ headers: { "Content-Type": "application/json" } },
			);
		},
	},
} as unknown as Parameters<typeof callMcpTool>[0];
const props: Parameters<typeof callMcpTool>[1] = {
	manifest,
	tediId: "tedi-1",
	aggregateMcpSlug: "tedix-unified",
	orgId: "org-1",
	skillId: "skill-1",
	runId: "run-1",
	executionEpoch: 0,
	namespaceToSlug: { notion_tedix: "notion-tedix" },
	mcpBaseHost: "mcp.tedix.dev",
	serviceToken: "test-service-token",
};
const workflow = {
	stepName: "discover",
	stepCount: 1,
	stepType: "do" as const,
	attempt: 1,
	phase: "run" as const,
	ordinal: 1,
};

test("admitted workflow delegates only the provider scope and rejects undeclared tools", async () => {
	await callMcpTool(env, props, {
		namespace: "notion_tedix",
		method: "notion_search",
		args: { query: "example" },
		workflow,
	});

	assert.equal(requests.length, 1);
	const headers = requests[0]!.headers;
	assert.equal(headers.get("X-Service-Binding"), "true");
	assert.equal(headers.get("X-Tedix-Tedi-Id"), "tedi-1");
	assert.equal(headers.get("X-Tedix-Tedi-Scopes"), "connections.execute");
	assert.equal(headers.get("X-Tedix-Org-Id"), "org-1");
	assert.equal(headers.get("Mcp-Name"), "notion_search");

	await assert.rejects(
		callMcpTool(env, props, {
			namespace: "notion_tedix",
			method: "notion_delete_page",
			args: { pageId: "page-1" },
			workflow,
		}),
		CapabilityNotDeclaredError,
	);
	assert.equal(requests.length, 1);
});

test("a stored tedi call requires its declared name and dispatches the current name", async () => {
	const call = {
		namespace: "tedi",
		method: "work_items_list",
		args: { limit: 1 },
		workflow,
	};
	const legacyProps = {
		...props,
		tediNamespace: "chief",
		manifest: { ...manifest, mcp: { tedi: ["work_items_list"] } },
	};
	let dispatched = 0;
	const probeEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				dispatched++;
				const body = (await new Request(input, init).json()) as {
					params: { name: string; arguments: { code: string } };
				};
				assert.equal(body.params.name, "code");
				assert.equal(
					body.params.arguments.code,
					'async () => await chief.list_work_items({"limit":1})',
				);
				return Response.json({
					jsonrpc: "2.0",
					id: "reply",
					result: { structuredContent: { executionId: "exec", result: [] } },
				});
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];

	await assert.rejects(
		callMcpTool(probeEnv, legacyProps, { ...call, method: "list_work_items" }),
		CapabilityNotDeclaredError,
	);
	assert.equal(dispatched, 0);
	assert.deepEqual(await callMcpTool(probeEnv, legacyProps, call), {
		__tedixMcpResult: true,
		value: [],
	});
	assert.equal(dispatched, 1);
});

test("typed credential miss crosses RPC and continuation pins the selected account", async () => {
	const recovery = {
		providerId: "notion",
		connectionInstanceId: "11111111-1111-4111-8111-111111111111",
		scope: "user" as const,
		scopes: ["read"],
	};
	let body: any;
	const missingEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				body = await new Request(input, init).json();
				return Response.json({
					jsonrpc: "2.0",
					id: "1",
					result: {
						isError: true,
						_meta: { "tedix/connectionRecovery": recovery },
						content: [{ type: "text", text: "missing" }],
					},
				});
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];
	assert.deepEqual(
		await callMcpTool(missingEnv, props, {
			namespace: "notion_tedix",
			method: "notion_search",
			args: {},
			workflow,
			connectionBinding: recovery,
		}),
		{ __tedixConnectionRequired: true, recovery },
	);
	assert.deepEqual(body.params._meta["tedix/expectedConnection"], recovery);
	const normal = await callMcpTool(env, props, {
		namespace: "notion_tedix",
		method: "notion_search",
		args: {},
		workflow,
	});
	assert.deepEqual(normal, { __tedixMcpResult: true, value: { ok: true } });
});

test("a bare method on a single-app wrapper resolves a page-two prefixed wire name", async () => {
	const calls: Array<{ host: string; method: string; name?: string }> = [];
	const listCursors: Array<string | undefined> = [];
	const wrapperEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				const body = (await request.json()) as {
					id: string;
					method: string;
					params?: { name?: string; cursor?: string };
				};
				calls.push({
					host: new URL(request.url).hostname,
					method: body.method,
					name: body.params?.name,
				});
				// The wrapper registers only its aggregated, prefixed tools. A
				// programmatic bare call materializes no tool, so the SDK server has
				// no tools/call handler at all and answers -32601.
				if (body.method === "tools/list") {
					listCursors.push(body.params?.cursor);
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: body.params?.cursor
							? {
									tools: [
										{
											name: "planetscale__planetscale_execute_read_query",
										},
									],
								}
							: {
									tools: [{ name: "planetscale__planetscale_list_databases" }],
									nextCursor: "page-2",
								},
					});
				}
				if (
					body.params?.name === "planetscale__planetscale_execute_read_query"
				) {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { content: [{ type: "text", text: '{"rows":[]}' }] },
					});
				}
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					error: { code: -32601, message: "Method not found" },
				});
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];

	const result = await callMcpTool(
		wrapperEnv,
		{
			...props,
			manifest: {
				...manifest,
				mcp: { planetscale_acme: ["planetscale_execute_read_query"] },
			},
			namespaceToSlug: { planetscale_acme: "planetscale-acme" },
		},
		{
			namespace: "planetscale_acme",
			method: "planetscale_execute_read_query",
			args: { query: "select 1" },
			workflow,
		},
	);

	assert.deepEqual(result, { __tedixMcpResult: true, value: { rows: [] } });
	assert.deepEqual(listCursors, [undefined, "page-2"]);
	assert.deepEqual(calls, [
		{
			host: "planetscale-acme.mcp.tedix.dev",
			method: "tools/call",
			name: "planetscale_execute_read_query",
		},
		{
			host: "planetscale-acme.mcp.tedix.dev",
			method: "tools/list",
			name: undefined,
		},
		{
			host: "planetscale-acme.mcp.tedix.dev",
			method: "tools/list",
			name: undefined,
		},
		{
			host: "planetscale-acme.mcp.tedix.dev",
			method: "tools/call",
			name: "planetscale__planetscale_execute_read_query",
		},
	]);
});

test("prefixed recovery rejects matches that are ambiguous across pages", async () => {
	const calls: string[] = [];
	const wrapperEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				const body = (await request.json()) as {
					id: string;
					method: string;
					params?: { name?: string; cursor?: string };
				};
				calls.push(
					body.method === "tools/list"
						? `list:${body.params?.cursor ?? "first"}`
						: `call:${body.params?.name ?? ""}`,
				);
				if (body.method === "tools/list") {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: body.params?.cursor
							? {
									tools: [{ name: "second__planetscale_execute_read_query" }],
								}
							: {
									tools: [{ name: "first__planetscale_execute_read_query" }],
									nextCursor: "page-2",
								},
					});
				}
				if (body.params?.name === "code") {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							content: [
								{
									type: "text",
									text: '{"executionId":"e1","result":{"via":"code"}}',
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
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];

	const result = await callMcpTool(
		wrapperEnv,
		{
			...props,
			manifest: {
				...manifest,
				mcp: { planetscale_acme: ["planetscale_execute_read_query"] },
			},
			namespaceToSlug: { planetscale_acme: "planetscale-acme" },
		},
		{
			namespace: "planetscale_acme",
			method: "planetscale_execute_read_query",
			args: { query: "select 1" },
			workflow,
		},
	);

	assert.deepEqual(result, {
		__tedixMcpResult: true,
		value: { via: "code" },
	});
	assert.deepEqual(calls, [
		"call:planetscale_execute_read_query",
		"list:first",
		"list:page-2",
		"call:code",
	]);
});

test("a proxy that rejects code with -32602 reuses the aggregate route for its namespace", async () => {
	const calls: string[] = [];
	const codeModeEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				const body = (await request.json()) as {
					id: string;
					method: string;
					params?: { name?: string };
				};
				const host = new URL(request.url).hostname;
				calls.push(`${host} ${body.method} ${body.params?.name ?? ""}`);
				if (body.method === "tools/list") {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { tools: [] },
					});
				}
				if (host.startsWith("tedix-unified.") && body.params?.name === "code") {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							content: [
								{
									type: "text",
									text: '{"executionId":"e1","result":{"hits":1}}',
								},
							],
						},
					});
				}
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					error:
						body.params?.name === "code"
							? { code: -32602, message: "Tool code not found" }
							: { code: -32601, message: "Method not found" },
				});
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];

	const runProps = {
		...props,
		runId: "run-code-mode-route",
		manifest: {
			...manifest,
			mcp: { firecrawl_tedix: ["firecrawl_search", "firecrawl_scrape"] },
		},
		namespaceToSlug: { firecrawl_tedix: "firecrawl-tedix" },
	};
	const request = {
		namespace: "firecrawl_tedix",
		method: "firecrawl_search",
		args: { query: "example" },
		workflow,
	};
	const result = await callMcpTool(codeModeEnv, runProps, request);

	assert.deepEqual(result, { __tedixMcpResult: true, value: { hits: 1 } });
	assert.deepEqual(calls, [
		"firecrawl-tedix.mcp.tedix.dev tools/call firecrawl_search",
		"firecrawl-tedix.mcp.tedix.dev tools/list ",
		"firecrawl-tedix.mcp.tedix.dev tools/call code",
		"tedix-unified.mcp.tedix.dev tools/call code",
	]);
	calls.length = 0;
	const nextResult = await callMcpTool(codeModeEnv, runProps, {
		...request,
		method: "firecrawl_scrape",
		args: { url: "https://example.com" },
		workflow: { ...workflow, ordinal: 2 },
	});
	assert.deepEqual(nextResult, result);
	assert.deepEqual(calls, ["tedix-unified.mcp.tedix.dev tools/call code"]);

	calls.length = 0;
	await callMcpTool(
		codeModeEnv,
		{ ...runProps, runId: "run-new-route" },
		request,
	);
	assert.equal(
		calls[0],
		"firecrawl-tedix.mcp.tedix.dev tools/call firecrawl_search",
	);
});

function namespaceMissEnv(calls: string[], missing: string) {
	return {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				const body = (await request.json()) as {
					id: string;
					method: string;
					params?: { name?: string };
				};
				const host = new URL(request.url).hostname;
				calls.push(`${host} ${body.method} ${body.params?.name ?? ""}`);
				if (body.method === "tools/list") {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { tools: [] },
					});
				}
				if (host.startsWith("tedix-unified.") && body.params?.name === "code") {
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: {
							isError: true,
							content: [
								{
									type: "text",
									text: `Execution error: ${missing} is not defined`,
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
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];
}

test("inherited and non-string mappings use aggregate recovery and unmapped diagnostics", async () => {
	for (const namespace of ["constructor", "toString", "__proto__"]) {
		for (const namespaceToSlug of [
			{},
			Object.create({ [namespace]: "inherited-app" }),
			{ [namespace]: { slug: "invalid-app" } } as unknown as Record<
				string,
				string
			>,
		]) {
			const calls: string[] = [];
			await assert.rejects(
				callMcpTool(
					namespaceMissEnv(calls, namespace),
					{
						...props,
						manifest: { ...manifest, mcp: { [namespace]: ["inspect"] } },
						namespaceToSlug,
					},
					{ namespace, method: "inspect", args: {}, workflow },
				),
				(error: unknown) => {
					assert.ok(error instanceof McpNamespaceUnavailableError);
					assert.ok(
						error.message.includes(`${namespace}.inspect names no app`),
					);
					return true;
				},
			);
			assert.deepEqual(calls, [
				`tedix-unified.mcp.tedix.dev tools/call ${namespace}__inspect`,
				"tedix-unified.mcp.tedix.dev tools/call code",
			]);
		}
	}
});

test("a namespace that names no app explains the miss instead of 'is not defined'", async () => {
	const calls: string[] = [];
	await assert.rejects(
		callMcpTool(
			namespaceMissEnv(calls, "resend_old_acme"),
			{
				...props,
				manifest: { ...manifest, mcp: { resend_old_acme: ["list-emails"] } },
				// A renamed app no longer resolves, so the namespace is unmapped.
				namespaceToSlug: {},
			},
			{
				namespace: "resend_old_acme",
				method: "list-emails",
				args: {},
				workflow,
			},
		),
		(error: unknown) => {
			assert.ok(error instanceof McpNamespaceUnavailableError);
			assert.match(
				error.message,
				/^MCP_NAMESPACE_UNAVAILABLE: env\.MCP\.resend_old_acme\.list-emails names no app in this organization/,
			);
			assert.match(error.message, /renamed or removed/);
			assert.match(error.message, /resend_old_acme is not defined/);
			return true;
		},
	);
	assert.equal(calls.at(-1), "tedix-unified.mcp.tedix.dev tools/call code");
});

test("a mapped app without the tool names the app, not just the namespace", async () => {
	const calls: string[] = [];
	await assert.rejects(
		callMcpTool(
			namespaceMissEnv(calls, "resend_acme"),
			{
				...props,
				manifest: { ...manifest, mcp: { resend_acme: ["list-emails"] } },
				namespaceToSlug: { resend_acme: "resend-acme" },
			},
			{
				namespace: "resend_acme",
				method: "list-emails",
				args: {},
				workflow,
			},
		),
		(error: unknown) => {
			assert.ok(error instanceof McpNamespaceUnavailableError);
			assert.match(
				error.message,
				/app "resend-acme" exposes no "list-emails" tool to this run/,
			);
			return true;
		},
	);
	assert.deepEqual(calls, [
		"resend-acme.mcp.tedix.dev tools/call list-emails",
		"resend-acme.mcp.tedix.dev tools/list ",
		"resend-acme.mcp.tedix.dev tools/call code",
		"tedix-unified.mcp.tedix.dev tools/call code",
	]);
});

test("a tool that answered earlier in the run reports the direct failure, not a missing namespace", async () => {
	const calls: string[] = [];
	const miss = namespaceMissEnv(calls, "github");
	let answered = false;
	const flakyEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				if (!answered) {
					answered = true;
					return Response.json({
						jsonrpc: "2.0",
						id: "first",
						result: { content: [{ type: "text", text: '{"ok":true}' }] },
					});
				}
				return miss.MCP_SERVICE.fetch(input, init);
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];
	const runProps = {
		...props,
		runId: "run-mid-run-loss",
		manifest: { ...manifest, mcp: { github: ["list_actions_resources"] } },
		namespaceToSlug: { github: "github-acme" },
	};
	const request = {
		namespace: "github",
		method: "list_actions_resources",
		args: {},
		workflow,
	};
	await callMcpTool(flakyEnv, runProps, request);
	await assert.rejects(callMcpTool(flakyEnv, runProps, request), (error) => {
		assert.ok(error instanceof McpToolLostMidRunError);
		assert.ok(!(error instanceof McpNamespaceUnavailableError));
		assert.match(
			error.message,
			/^MCP_TOOL_LOST_MID_RUN: env\.MCP\.github\.list_actions_resources answered earlier in this run/,
		);
		assert.match(
			error.message,
			/failed with: MCP tool error -32601: Method not found/,
		);
		assert.match(error.message, /one provider call per step\.do/);
		return true;
	});
	// Another run that never reached the tool keeps the namespace diagnosis.
	await assert.rejects(
		callMcpTool(miss, { ...runProps, runId: "run-never-reached" }, request),
		McpNamespaceUnavailableError,
	);
});

test("a mapped wrapper without the skill's namespace falls through to the organization gateway", async () => {
	// `github-tedix` is a Code Mode wrapper; the org gateway mounts it as
	// `github_tedix`. When the wrapper's own `code` endpoint binds neither the
	// declared alias nor the install namespace, a skill declaring
	// `github_tedix` must reach the gateway, not stop at the wrapper's miss.
	const calls: string[] = [];
	const wrapperEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				const body = (await request.json()) as {
					id: string;
					method: string;
					params?: { name?: string; arguments?: { code?: string } };
				};
				const host = new URL(request.url).hostname;
				calls.push(`${host} ${body.method} ${body.params?.name ?? ""}`);
				if (body.method === "tools/list")
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { tools: [{ name: "code" }] },
					});
				if (body.params?.name !== "code")
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						error: { code: -32601, message: "Method not found" },
					});
				const code = body.params?.arguments?.code ?? "";
				const missing = !host.startsWith("github-tedix.")
					? null
					: code.includes("github_tedix.")
						? "github_tedix"
						: code.includes("github.")
							? "github"
							: null;
				const text = missing
					? `Execution error: ${missing} is not defined`
					: '{"commits":1}';
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						isError: missing !== null,
						content: [{ type: "text", text }],
					},
				});
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];

	const result = await callMcpTool(
		wrapperEnv,
		{
			...props,
			runId: "run-wrapper-gateway-fallback",
			manifest: { ...manifest, mcp: { github_tedix: ["list_commits"] } },
			namespaceToSlug: { github_tedix: "github-tedix" },
		},
		{
			namespace: "github_tedix",
			method: "list_commits",
			args: {},
			workflow,
		},
	);

	assert.deepEqual(result, { __tedixMcpResult: true, value: { commits: 1 } });
	assert.deepEqual(calls, [
		"github-tedix.mcp.tedix.dev tools/call list_commits",
		"github-tedix.mcp.tedix.dev tools/list ",
		"github-tedix.mcp.tedix.dev tools/call code",
		"github-tedix.mcp.tedix.dev tools/call code",
		"tedix-unified.mcp.tedix.dev tools/call code",
	]);
});

test("a slug-alias declaration reaches the install's own Code Mode namespace before the gateway", async () => {
	// `github-tedix` serves `github.*` on its own `code` endpoint. A skill
	// declaring the slug-derived `github_tedix` alias still reaches the
	// install even when the organization gateway mounts no such namespace.
	const calls: string[] = [];
	const wrapperEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				const body = (await request.json()) as {
					id: string;
					method: string;
					params?: { name?: string; arguments?: { code?: string } };
				};
				const host = new URL(request.url).hostname;
				const code = body.params?.arguments?.code ?? "";
				calls.push(`${host} ${body.method} ${body.params?.name ?? ""} ${code}`);
				if (body.method === "tools/list")
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						result: { tools: [{ name: "code" }] },
					});
				if (body.params?.name !== "code")
					return Response.json({
						jsonrpc: "2.0",
						id: body.id,
						error: { code: -32601, message: "Method not found" },
					});
				const missing = code.includes("github_tedix.")
					? "github_tedix"
					: code.includes("github.")
						? null
						: "unexpected";
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						isError: missing !== null,
						content: [
							{
								type: "text",
								text: missing
									? `Execution error: ${missing} is not defined`
									: '{"commits":1}',
							},
						],
					},
				});
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];

	const result = await callMcpTool(
		wrapperEnv,
		{
			...props,
			manifest: { ...manifest, mcp: { github_tedix: ["list_commits"] } },
			namespaceToSlug: { github_tedix: "github-tedix" },
		},
		{
			namespace: "github_tedix",
			method: "list_commits",
			args: {},
			workflow,
		},
	);

	assert.deepEqual(result, { __tedixMcpResult: true, value: { commits: 1 } });
	assert.deepEqual(
		calls.map((call) => `${call.split(" ")[0]} ${call.split(" ")[1]}`),
		[
			"github-tedix.mcp.tedix.dev tools/call",
			"github-tedix.mcp.tedix.dev tools/list",
			"github-tedix.mcp.tedix.dev tools/call",
			"github-tedix.mcp.tedix.dev tools/call",
		],
	);
	assert.ok(calls.some((call) => call.includes("github.list_commits")));
	assert.ok(!calls.some((call) => call.includes("tedix-unified")));
});

test("an unrelated Code Mode failure keeps its original error", async () => {
	await assert.rejects(
		callMcpTool(
			namespaceMissEnv([], "somethingElse"),
			{
				...props,
				manifest: { ...manifest, mcp: { resend_acme: ["list-emails"] } },
				namespaceToSlug: { resend_acme: "resend-acme" },
			},
			{
				namespace: "resend_acme",
				method: "list-emails",
				args: {},
				workflow,
			},
		),
		(error: unknown) => {
			assert.ok(!(error instanceof McpNamespaceUnavailableError));
			assert.match((error as Error).message, /somethingElse is not defined/);
			return true;
		},
	);
});

test("reasoning unwraps real MCP bridge receipts while retaining the synthesis request", async () => {
	const sessionKey = "workflow:synth:example";
	const programs: string[] = [];
	const pending = {
		ok: true,
		run_id: "synthesis-run",
		session_key: sessionKey,
		pending: true,
		assistant: null,
	};
	const settled = {
		ok: true,
		run_id: "synthesis-run",
		session_key: sessionKey,
		assistant: { content: "Project purpose" },
	};
	const probeEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const body = (await new Request(input, init).json()) as {
					params: { arguments: { code: string } };
				};
				programs.push(body.params.arguments.code);
				pending.run_id = settled.run_id = nativeRunForProgram(
					body.params.arguments.code,
				);
				return Response.json({
					jsonrpc: "2.0",
					id: "reply",
					result: {
						structuredContent: {
							executionId: "execution",
							result: programs.length === 1 ? pending : settled,
						},
					},
				});
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];
	let now = 0;
	const result = await awaitReasonTurn(
		sessionKey,
		() =>
			callMcpTool(
				probeEnv,
				{
					...props,
					tediNamespace: "chief",
					manifest: {
						...manifest,
						mcp: { tedi: ["run_tedi_turn"] },
						expectedAnnotations: { destructive: false, readOnly: false },
					},
				},
				{
					namespace: "tedi",
					method: "run_tedi_turn",
					workflow,
					args: {
						session_key: sessionKey,
						text: "Explain the project purpose",
						client_request_id: "reason:stable",
					},
				},
			),
		{
			now: () => now,
			sleep: async (ms) => {
				now += ms;
			},
		},
	);
	assert.deepEqual(result, settled);
	assert.equal(programs.length, 2);
	assert.equal(programs[0], programs[1]);
	assert.match(programs[0]!, /"client_request_id":"wftedi_[0-9a-f]{64}"/);
});

test("slow synthesis recovers after the bridge's first task wait expires", async () => {
	const sessionKey = "workflow:synth:slow";
	let taskId = "";
	const programs: string[] = [];
	const taskReads: string[] = [];
	let elapsed = 0;
	const clock = spyOn(Date, "now").mockImplementation(() => elapsed);
	const probeEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const body = (await new Request(input, init).json()) as {
					method: string;
					params: { taskId: string; arguments: { code: string } };
				};
				if (body.method === "tools/call") {
					programs.push(body.params.arguments.code);
					taskId = `tedi:tedi-1:${nativeRunForProgram(body.params.arguments.code)}`;
					return Response.json({
						jsonrpc: "2.0",
						id: "dispatch",
						result: {
							structuredContent: {
								executionId: "execution",
								result: {
									ok: true,
									accepted: true,
									pending: true,
									assistant: null,
									task: { id: taskId, pollWith: "tasks/get" },
								},
							},
						},
					});
				}
				assert.equal(body.method, "tasks/get");
				taskReads.push(body.params.taskId);
				if (taskReads.length === 1) {
					elapsed += 180_000;
					return Response.json({
						jsonrpc: "2.0",
						id: "pending",
						result: { taskId, status: "working" },
					});
				}
				return Response.json({
					jsonrpc: "2.0",
					id: "settled",
					result: {
						taskId,
						status: "completed",
						result: {
							structuredContent: {
								assistant: { content: "Slow synthesis answer" },
							},
						},
					},
				});
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];
	try {
		const result = await awaitReasonTurn(
			sessionKey,
			() =>
				callMcpTool(
					probeEnv,
					{
						...props,
						tediNamespace: "chief",
						manifest: {
							...manifest,
							mcp: { tedi: ["run_tedi_turn"] },
							expectedAnnotations: { destructive: false, readOnly: false },
						},
					},
					{
						namespace: "tedi",
						method: "run_tedi_turn",
						workflow,
						args: {
							session_key: sessionKey,
							text: "Synthesize the research",
							client_request_id: "reason:stable-slow",
						},
					},
				),
			{
				now: () => elapsed,
				sleep: async (ms) => {
					elapsed += ms;
				},
			},
		);
		assert.deepEqual(result, {
			assistant: { content: "Slow synthesis answer" },
		});
		assert.equal(programs.length, 2);
		assert.equal(programs[0], programs[1]);
		assert.match(programs[0]!, /"client_request_id":"wftedi_[0-9a-f]{64}"/);
		assert.match(programs[0]!, /"session_key":"workflow:synth:slow"/);
		assert.deepEqual(taskReads, [taskId, taskId]);
		assert.equal(elapsed, 182_500);
	} finally {
		clock.mockRestore();
	}
});

test("a failed tedi turn ends the waiting call with a permanent error", async () => {
	const taskId = "tedi:tedi-1:run-failed";
	const methods: string[] = [];
	const failedTurnEnv = {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const body = (await new Request(input, init).json()) as {
					method: string;
				};
				methods.push(body.method);
				if (body.method === "tools/call") {
					const accepted = {
						ok: true,
						accepted: true,
						pending: true,
						assistant: null,
						task: { id: taskId, pollWith: "tasks/get" },
					};
					return Response.json({
						jsonrpc: "2.0",
						id: "call",
						result: {
							structuredContent: accepted,
							content: [{ type: "text", text: JSON.stringify(accepted) }],
						},
					});
				}
				return Response.json({
					jsonrpc: "2.0",
					id: "get",
					result: {
						taskId,
						status: "failed",
						error: { message: "Turn failed: tool registry unavailable" },
					},
				});
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];
	const startedAt = Date.now();
	await assert.rejects(
		callMcpTool(
			failedTurnEnv,
			{
				...props,
				manifest: {
					...manifest,
					mcp: { notion_tedix: ["run_tedi_turn"] },
					expectedAnnotations: { destructive: false, readOnly: false },
				},
			},
			{
				namespace: "notion_tedix",
				method: "run_tedi_turn",
				args: { session_key: "factory:example", text: "Report" },
				workflow,
			},
		),
		(error: unknown) => {
			assert.match(
				(error as Error).message,
				/^MCP_TASK_FAILED: run_tedi_turn task tedi:tedi-1:run-failed failed: Turn failed: tool registry unavailable$/,
			);
			return true;
		},
	);
	assert.deepEqual(methods, ["tools/call", "tasks/get"]);
	assert.ok(Date.now() - startedAt < 5_000);
});

for (const failure of [
	"tool",
	"protocol",
	"transport",
	"approval",
	"connection",
	"task",
] as const) {
	test(`mapped Code Mode ${failure} failure is not replayed on the aggregate`, async () => {
		const calls: string[] = [];
		const recovery = {
			providerId: "notion",
			connectionInstanceId: "11111111-1111-4111-8111-111111111111",
			scope: "user" as const,
			scopes: ["write"],
		};
		const failureEnv = {
			MCP_SERVICE: {
				fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
					const request = new Request(input, init);
					const body = (await request.json()) as {
						id: string;
						method: string;
						params?: { name?: string };
					};
					const host = new URL(request.url).hostname;
					calls.push(`${host} ${body.method} ${body.params?.name ?? ""}`);
					if (body.method === "tools/list") {
						return Response.json({
							jsonrpc: "2.0",
							id: body.id,
							result: { tools: [{ name: "code" }] },
						});
					}
					if (body.method === "tasks/get") {
						return Response.json({
							jsonrpc: "2.0",
							id: body.id,
							result: {
								taskId: "task-failed",
								status: "failed",
								error: { message: "Method not found after provider write" },
							},
						});
					}
					if (body.params?.name !== "code") {
						return Response.json({
							jsonrpc: "2.0",
							id: body.id,
							error: { code: -32601, message: "Method not found" },
						});
					}
					assert.equal(
						host,
						"notion-tedix.mcp.tedix.dev",
						"must not replay at another target",
					);
					if (failure === "transport")
						throw new Error("response lost after provider write");
					if (failure === "protocol") {
						return Response.json({
							jsonrpc: "2.0",
							id: body.id,
							error: {
								code: -32602,
								message: "Method not found after provider write",
							},
						});
					}
					if (failure === "task") {
						return Response.json({
							jsonrpc: "2.0",
							id: body.id,
							result: {
								structuredContent: {
									executionId: "e-failed",
									result: { resultType: "task", taskId: "task-failed" },
								},
							},
						});
					}
					const result =
						failure === "approval"
							? { resultType: "input_required", inputRequests: [] }
							: {
									isError: true,
									...(failure === "connection"
										? { _meta: { "tedix/connectionRecovery": recovery } }
										: {}),
									content: [
										{
											type: "text",
											text: "Method not found after provider write",
										},
									],
								};
					return Response.json({ jsonrpc: "2.0", id: body.id, result });
				},
			},
		} as unknown as Parameters<typeof callMcpTool>[0];
		const operation = callMcpTool(failureEnv, props, {
			namespace: "notion_tedix",
			method: "notion_search",
			args: {},
			workflow,
		});
		if (failure === "connection") {
			assert.deepEqual(await operation, {
				__tedixConnectionRequired: true,
				recovery,
			});
		} else {
			await assert.rejects(
				operation,
				failure === "approval"
					? /MCP_INPUT_REQUIRED/
					: failure === "transport"
						? /response lost after provider write/
						: /Method not found after provider write/,
			);
		}
		assert.deepEqual(calls, [
			"notion-tedix.mcp.tedix.dev tools/call notion_search",
			"notion-tedix.mcp.tedix.dev tools/list ",
			"notion-tedix.mcp.tedix.dev tools/call code",
			...(failure === "task" ? ["notion-tedix.mcp.tedix.dev tasks/get "] : []),
		]);
	});
}
