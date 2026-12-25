import assert from "node:assert/strict";
import { mock, spyOn, test } from "bun:test";
import type { CapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { buildRuntimeRunId } from "@tedix/api-contract/utils/runtime-identity";
import { awaitReasonTurn } from "../src/reason-core";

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
const notionSearch = {
	namespace: "notion_tedix",
	method: "notion_search",
	args: { query: "example" },
	workflow,
};
const recovery = {
	providerId: "notion",
	connectionInstanceId: "11111111-1111-4111-8111-111111111111",
	scope: "user" as const,
	scopes: ["read"],
};

type RpcCall = {
	id: string;
	method: string;
	params?: {
		name?: string;
		cursor?: string;
		taskId?: string;
		arguments?: { code?: string };
		_meta?: Record<string, unknown>;
	};
};
type RpcReply =
	| { result: unknown }
	| { error: { code: number; message: string } };

function rpcEnv(reply: (call: RpcCall, request: Request) => RpcReply) {
	return {
		MCP_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				const call = (await request.json()) as RpcCall;
				return Response.json({
					jsonrpc: "2.0",
					id: call.id,
					...reply(call, request),
				});
			},
		},
	} as unknown as Parameters<typeof callMcpTool>[0];
}

const methodNotFound = { error: { code: -32601, message: "Method not found" } };

function textReply(text: string, isError = false): RpcReply {
	return { result: { isError, content: [{ type: "text", text }] } };
}

function codeReply(result: unknown): RpcReply {
	return { result: { structuredContent: { executionId: "exec", result } } };
}

function listTools(names: string[], nextCursor?: string): RpcReply {
	return { result: { tools: names.map((name) => ({ name })), nextCursor } };
}

test("admitted workflow delegates only the provider scope and rejects undeclared tools", async () => {
	const requests: Request[] = [];
	const env = rpcEnv((_, request) => {
		requests.push(request);
		return textReply('{"ok":true}');
	});

	await assert.rejects(
		callMcpTool(env, props, { ...notionSearch, method: "notion_delete_page" }),
		CapabilityNotDeclaredError,
	);
	assert.equal(requests.length, 0);

	await callMcpTool(env, props, notionSearch);
	assert.equal(requests.length, 1);
	const { headers } = requests[0]!;
	assert.equal(headers.get("X-Service-Binding"), "true");
	assert.equal(headers.get("Authorization"), "Bearer test-service-token");
	assert.equal(headers.get("X-Tedix-Tedi-Id"), "tedi-1");
	assert.equal(headers.get("X-Tedix-Tedi-Scopes"), "connections.execute");
	assert.equal(headers.get("X-Tedix-Org-Id"), "org-1");
	assert.equal(headers.get("Mcp-Name"), "notion_search");
});

test("a stored tedi call requires its declared name and dispatches the current name", async () => {
	const request = {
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
	const dispatched: Array<string | undefined> = [];
	const env = rpcEnv(({ params }) => {
		assert.equal(params?.name, "code");
		dispatched.push(params?.arguments?.code);
		return codeReply([]);
	});

	await assert.rejects(
		callMcpTool(env, legacyProps, { ...request, method: "list_work_items" }),
		CapabilityNotDeclaredError,
	);
	assert.deepEqual(dispatched, []);
	await callMcpTool(env, legacyProps, request);
	assert.deepEqual(dispatched, [
		'async () => await chief.list_work_items({"limit":1})',
	]);
});

test("typed credential miss crosses RPC and continuation pins the selected account", async () => {
	const forwardedBindings: unknown[] = [];
	const env = rpcEnv(({ params }) => {
		forwardedBindings.push(params?._meta?.["tedix/expectedConnection"]);
		return {
			result: {
				isError: true,
				_meta: { "tedix/connectionRecovery": recovery },
			},
		};
	});

	assert.deepEqual(
		await callMcpTool(env, props, {
			...notionSearch,
			connectionBinding: recovery,
		}),
		{ __tedixConnectionRequired: true, recovery },
	);
	assert.ok(forwardedBindings.length > 0);
	for (const binding of forwardedBindings) assert.deepEqual(binding, recovery);
});

test("a parked call crosses RPC only for a step that can wait", async () => {
	const approval = {
		approvalRequestId: "33333333-3333-8333-8333-333333333333",
		url: "https://os.example.test/work",
	};
	const hints: unknown[] = [];
	const env = rpcEnv(({ params }) => {
		hints.push(params?._meta?.["com.tedix/skillCallApproval"]);
		return {
			result: {
				isError: true,
				_meta: { "com.tedix/skillCallApprovalPending": approval },
			},
		};
	});
	assert.deepEqual(
		await callMcpTool(env, props, { ...notionSearch, approval: "park" }),
		{ __tedixApprovalPending: true, approval },
	);
	await assert.rejects(
		callMcpTool(env, props, notionSearch),
		/MCP_APPROVAL_PENDING/,
	);
	assert.deepEqual([...new Set(hints)], ["park", undefined]);
});

const readQuery = {
	namespace: "planetscale_acme",
	method: "planetscale_execute_read_query",
	args: { query: "select 1" },
	workflow,
};
const readQueryProps = {
	...props,
	manifest: { ...manifest, mcp: { planetscale_acme: [readQuery.method] } },
	namespaceToSlug: { planetscale_acme: "planetscale-acme" },
};

for (const ambiguous of [false, true]) {
	test(
		ambiguous
			? "prefixed recovery rejects matches that are ambiguous across pages"
			: "a bare method resolves a page-two prefixed wire name",
		async () => {
			const prefixed = "planetscale__planetscale_execute_read_query";
			const calledTools: Array<string | undefined> = [];
			const env = rpcEnv(({ method, params }, request) => {
				assert.equal(
					new URL(request.url).hostname,
					"planetscale-acme.mcp.tedix.dev",
				);
				if (method === "tools/list") {
					if (params?.cursor === "page-2") return listTools([prefixed]);
					assert.equal(params?.cursor, undefined);
					const firstTool = ambiguous
						? "other__planetscale_execute_read_query"
						: "planetscale__planetscale_list_databases";
					return listTools([firstTool], "page-2");
				}
				calledTools.push(params?.name);
				if (params?.name === prefixed) return textReply('{"rows":[]}');
				if (params?.name === "code") return codeReply({ via: "code" });
				return methodNotFound;
			});
			const result = await callMcpTool(
				env,
				{ ...readQueryProps, runId: `run-query-${ambiguous}` },
				readQuery,
			);
			assert.deepEqual(calledTools, [
				readQuery.method,
				ambiguous ? "code" : prefixed,
			]);
			assert.deepEqual(result, {
				__tedixMcpResult: true,
				value: ambiguous ? { via: "code" } : { rows: [] },
			});
		},
	);
}

test("a proxy that rejects code with -32602 reuses the aggregate route only within the run", async () => {
	const codeHosts: string[] = [];
	const directTools: Array<string | undefined> = [];
	const env = rpcEnv(({ method, params }, request) => {
		const host = new URL(request.url).hostname;
		if (method === "tools/list") return listTools([]);
		if (params?.name !== "code") {
			directTools.push(params?.name);
			return methodNotFound;
		}
		codeHosts.push(host);
		if (host === "tedix-unified.mcp.tedix.dev") return codeReply({ hits: 1 });
		return { error: { code: -32602, message: "Tool code not found" } };
	});
	const runProps = {
		...props,
		runId: "run-code-mode-route",
		manifest: {
			...manifest,
			mcp: { notion_tedix: ["notion_search", "notion_list"] },
		},
	};

	assert.deepEqual(await callMcpTool(env, runProps, notionSearch), {
		__tedixMcpResult: true,
		value: { hits: 1 },
	});
	await callMcpTool(env, runProps, {
		...notionSearch,
		method: "notion_list",
		workflow: { ...workflow, ordinal: 2 },
	});
	assert.deepEqual(directTools, ["notion_search"]);
	assert.deepEqual(codeHosts, [
		"notion-tedix.mcp.tedix.dev",
		"tedix-unified.mcp.tedix.dev",
		"tedix-unified.mcp.tedix.dev",
	]);

	await callMcpTool(env, { ...runProps, runId: "run-new-route" }, notionSearch);
	assert.deepEqual(directTools, ["notion_search", "notion_search"]);
	assert.equal(codeHosts[3], "notion-tedix.mcp.tedix.dev");
});

function namespaceMissEnv(missing: string, appHost?: string) {
	return rpcEnv(({ method, params }, request) => {
		const host = new URL(request.url).hostname;
		const isGateway = host === "tedix-unified.mcp.tedix.dev";
		assert.ok(isGateway || host === appHost, `unexpected MCP host: ${host}`);
		if (method === "tools/list") return listTools([]);
		if (params?.name === "code" && isGateway) {
			return textReply(`Execution error: ${missing} is not defined`, true);
		}
		return methodNotFound;
	});
}

for (const { label, namespace, namespaceToSlug, appHost, diagnostic } of [
	{
		label: "an unmapped namespace",
		namespace: "resend_old",
		namespaceToSlug: {},
		diagnostic: /resend_old\.inspect names no app in this organization/,
	},
	{
		label: "a prototype property",
		namespace: "constructor",
		namespaceToSlug: {},
		diagnostic: /constructor\.inspect names no app/,
	},
	{
		label: "an inherited string mapping",
		namespace: "resend_acme",
		namespaceToSlug: Object.create({ resend_acme: "inherited-app" }) as Record<
			string,
			string
		>,
		diagnostic: /resend_acme\.inspect names no app/,
	},
	{
		label: "an invalid mapping value",
		namespace: "resend_acme",
		namespaceToSlug: {
			resend_acme: { slug: "invalid-app" },
		} as unknown as Record<string, string>,
		diagnostic: /resend_acme\.inspect names no app/,
	},
	{
		label: "a mapped app without the tool",
		namespace: "resend_acme",
		namespaceToSlug: { resend_acme: "resend-acme" },
		appHost: "resend-acme.mcp.tedix.dev",
		diagnostic: /app "resend-acme" exposes no "inspect" tool to this run/,
	},
] satisfies Array<{
	label: string;
	namespace: string;
	namespaceToSlug: Record<string, string>;
	appHost?: string;
	diagnostic: RegExp;
}>) {
	test(`${label} gets a namespace-specific diagnosis`, async () => {
		await assert.rejects(
			callMcpTool(
				namespaceMissEnv(namespace, appHost),
				{
					...props,
					manifest: { ...manifest, mcp: { [namespace]: ["inspect"] } },
					namespaceToSlug,
				},
				{ namespace, method: "inspect", args: {}, workflow },
			),
			(error: unknown) =>
				error instanceof McpNamespaceUnavailableError &&
				diagnostic.test(error.message),
		);
	});
}

test("a tool that answered earlier reports the direct failure only in the same run", async () => {
	const runProps = { ...props, runId: "run-mid-run-loss" };
	await callMcpTool(
		rpcEnv(() => textReply('{"ok":true}')),
		runProps,
		notionSearch,
	);

	const unavailable = namespaceMissEnv(
		notionSearch.namespace,
		"notion-tedix.mcp.tedix.dev",
	);
	await assert.rejects(
		callMcpTool(unavailable, runProps, notionSearch),
		(error: unknown) =>
			error instanceof McpToolLostMidRunError &&
			/MCP tool error -32601: Method not found/.test(error.message),
	);
	await assert.rejects(
		callMcpTool(
			unavailable,
			{ ...runProps, runId: "run-never-reached" },
			notionSearch,
		),
		McpNamespaceUnavailableError,
	);
});

for (const installHasTool of [true, false]) {
	test(
		installHasTool
			? "a slug alias reaches the install's own Code Mode namespace"
			: "a wrapper missing both aliases falls through to the organization gateway",
		async () => {
			const env = rpcEnv(({ method, params }, request) => {
				if (method === "tools/list") return listTools(["code"]);
				if (params?.name !== "code") return methodNotFound;
				const host = new URL(request.url).hostname;
				const namespace = params.arguments?.code?.match(
					/\b(github_tedix|github)\.list_commits\(/,
				)?.[1];
				assert.ok(namespace, "the generated call must target list_commits");
				if (host === "tedix-unified.mcp.tedix.dev") {
					assert.ok(
						!installHasTool,
						"the install should have answered before the gateway",
					);
					assert.equal(namespace, "github_tedix");
					return codeReply({ via: "gateway" });
				}
				assert.equal(host, "github-tedix.mcp.tedix.dev");
				return installHasTool && namespace === "github"
					? codeReply({ via: "install" })
					: textReply(`Execution error: ${namespace} is not defined`, true);
			});

			assert.deepEqual(
				await callMcpTool(
					env,
					{
						...props,
						runId: `run-wrapper-${installHasTool}`,
						manifest: { ...manifest, mcp: { github_tedix: ["list_commits"] } },
						namespaceToSlug: { github_tedix: "github-tedix" },
					},
					{
						namespace: "github_tedix",
						method: "list_commits",
						args: {},
						workflow,
					},
				),
				{
					__tedixMcpResult: true,
					value: { via: installHasTool ? "install" : "gateway" },
				},
			);
		},
	);
}

test("an unrelated Code Mode failure keeps its original error", async () => {
	await assert.rejects(
		callMcpTool(
			namespaceMissEnv("somethingElse", "notion-tedix.mcp.tedix.dev"),
			props,
			notionSearch,
		),
		(error: Error) =>
			!(error instanceof McpNamespaceUnavailableError) &&
			error.message.includes("somethingElse is not defined"),
	);
});

test("slow synthesis recovers after the bridge's first task wait expires", async () => {
	const sessionKey = "workflow:synth:slow";
	const programs: string[] = [];
	const taskReads: Array<string | undefined> = [];
	let taskId: string;
	let elapsed = 0;
	const clock = spyOn(Date, "now").mockImplementation(() => elapsed);
	const env = rpcEnv(({ method, params }) => {
		if (method === "tools/call") {
			const code = params?.arguments?.code;
			assert.ok(code);
			programs.push(code);
			const turnKey = code.match(
				/"client_request_id":"(wftedi_[0-9a-f]{64})"/,
			)?.[1];
			assert.ok(turnKey);
			const nativeRunId = buildRuntimeRunId({
				tediId: "tedi-1",
				turnKey,
				surface: "mcp",
			});
			taskId = `tedi:tedi-1:${nativeRunId}`;
			return codeReply({
				ok: true,
				accepted: true,
				pending: true,
				assistant: null,
				task: { id: taskId, pollWith: "tasks/get" },
			});
		}
		assert.equal(method, "tasks/get");
		taskReads.push(params?.taskId);
		if (taskReads.length === 1) {
			elapsed += 180_000;
			return { result: { taskId, status: "working" } };
		}
		return {
			result: {
				taskId,
				status: "completed",
				result: {
					structuredContent: {
						assistant: { content: "Slow synthesis answer" },
					},
				},
			},
		};
	});
	const runProps = {
		...props,
		tediNamespace: "chief",
		manifest: {
			...manifest,
			mcp: { tedi: ["run_tedi_turn"] },
			expectedAnnotations: { destructive: false, readOnly: false },
		},
	};
	const request = {
		namespace: "tedi",
		method: "run_tedi_turn",
		workflow,
		args: {
			session_key: sessionKey,
			text: "Synthesize the research",
			client_request_id: "reason:stable-slow",
		},
	};
	try {
		const result = await awaitReasonTurn(
			sessionKey,
			() => callMcpTool(env, runProps, request),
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
		assert.match(programs[0]!, /"session_key":"workflow:synth:slow"/);
		assert.deepEqual(taskReads, [taskId!, taskId!]);
	} finally {
		clock.mockRestore();
	}
});

const failureMessage = "Method not found after provider write";
for (const { label, reply, error } of [
	{
		label: "tool",
		reply: () => textReply(failureMessage, true),
		error: /Method not found after provider write/,
	},
	{
		label: "protocol",
		reply: () => ({ error: { code: -32602, message: failureMessage } }),
		error: /Method not found after provider write/,
	},
	{
		label: "transport",
		reply: () => {
			throw new Error("response lost after provider write");
		},
		error: /response lost after provider write/,
	},
	{
		label: "approval",
		reply: () => ({
			result: { resultType: "input_required", inputRequests: [] },
		}),
		error: /MCP_INPUT_REQUIRED/,
	},
	{
		label: "connection",
		reply: () => ({
			result: {
				isError: true,
				_meta: { "tedix/connectionRecovery": recovery },
				content: [{ type: "text", text: failureMessage }],
			},
		}),
	},
	{
		label: "task",
		reply: () => codeReply({ resultType: "task", taskId: "task-failed" }),
		error: /MCP_TASK_FAILED:.*Method not found after provider write/,
	},
] satisfies Array<{ label: string; reply: () => RpcReply; error?: RegExp }>) {
	test(`mapped Code Mode ${label} failure is not replayed`, async () => {
		const codeHosts: string[] = [];
		const taskReads: Array<string | undefined> = [];
		const env = rpcEnv(({ method, params }, request) => {
			if (method === "tools/list") return listTools(["code"]);
			if (method === "tasks/get") {
				taskReads.push(params?.taskId);
				return {
					result: {
						taskId: "task-failed",
						status: "failed",
						error: { message: failureMessage },
					},
				};
			}
			if (params?.name !== "code") return methodNotFound;
			codeHosts.push(new URL(request.url).hostname);
			return reply();
		});
		const result = callMcpTool(env, props, notionSearch);
		if (error) {
			await assert.rejects(result, error);
		} else {
			assert.deepEqual(await result, {
				__tedixConnectionRequired: true,
				recovery,
			});
		}
		assert.deepEqual(codeHosts, ["notion-tedix.mcp.tedix.dev"]);
		assert.deepEqual(taskReads, label === "task" ? ["task-failed"] : []);
	});
}
