import assert from "node:assert/strict";
import { test } from "bun:test";
import {
	McpInputRequiredError,
	unwrapJsonRpcToolResult as unwrapToolResult,
} from "@tedix/mcp-shared/tool-result";
import { isToolNotFoundError } from "../src/mcp-bridge-errors";
import {
	buildCodeModeCallSource,
	buildModernMcpBridgeRequest,
	codeModeAppNamespaces,
	extractPendingTediTaskId,
	injectWorkflowToolIdentity,
	injectWorkflowWorkItemMeta,
	needsAggregateCredentialRecovery,
	recordedTediTask,
	resolveMcpTarget,
	selectMcpToolNameFromList,
} from "../src/mcp-bridge-utils";
import {
	McpUpstreamResponseTooLargeError,
	readBoundedMcpResponseText,
	unwrapMcpResponseBody,
} from "../src/mcp-response-reader";

test("missing-tool recovery requires an exact MCP error for the requested tool", () => {
	const message = "MCP tool error -32602: Tool notion_search not found";
	const error = new Error(message);
	assert.equal(isToolNotFoundError(error, "notion_search"), true);
	assert.equal(isToolNotFoundError(error, "search"), false);
	for (const detail of [
		`Provider reported: ${message}`,
		`${message} after dispatch`,
	]) {
		assert.equal(
			isToolNotFoundError(new Error(detail), "notion_search"),
			false,
		);
	}
});

test("the service bridge sets sessionless routing headers and protects protocol metadata", () => {
	const args = { text: "operate" };
	const workflow = { runId: "run-1" };
	const request = buildModernMcpBridgeRequest({
		jsonrpc: "2.0",
		id: "call-1",
		method: "tools/call",
		params: {
			name: "ceo__run_tedi_turn",
			arguments: args,
			_meta: {
				"io.modelcontextprotocol/protocolVersion": "tenant-spoof",
				"com.tedix/workflowStep": workflow,
			},
		},
	});
	assert.deepEqual(request.headers, {
		"MCP-Protocol-Version": "2026-07-28",
		"Mcp-Method": "tools/call",
		"Mcp-Name": "ceo__run_tedi_turn",
	});
	const params = request.body.params as {
		arguments: unknown;
		_meta: Record<string, unknown>;
	};
	assert.deepEqual(params.arguments, args);
	assert.equal(
		params._meta["io.modelcontextprotocol/protocolVersion"],
		"2026-07-28",
	);
	assert.deepEqual(params._meta["io.modelcontextprotocol/clientCapabilities"], {
		extensions: { "io.modelcontextprotocol/tasks": {} },
	});
	assert.deepEqual(params._meta["com.tedix/workflowStep"], workflow);

	const task = buildModernMcpBridgeRequest({
		method: "tasks/get",
		params: { taskId: "tedi-run-1" },
	});
	assert.equal(task.headers["Mcp-Name"], "tedi-run-1");
	const list = buildModernMcpBridgeRequest({ method: "tools/list" });
	assert.equal(list.headers["Mcp-Method"], "tools/list");
	assert.equal(list.headers["Mcp-Name"], undefined);
});

test("admitted Work and tedi identity override tenant-supplied values", () => {
	const meta = { "com.tedix/workflowStep": { runId: "run-1" } };
	assert.deepEqual(
		injectWorkflowWorkItemMeta(
			{ ...meta, "io.tedix/workItemId": "tenant-spoof" },
			"work-admitted",
		),
		{ ...meta, "io.tedix/workItemId": "work-admitted" },
	);
	assert.deepEqual(injectWorkflowWorkItemMeta(meta, null), meta);
	assert.deepEqual(
		injectWorkflowToolIdentity(
			"cognitive",
			"record_artifact",
			{ name: "report.html", tediId: "tenant-spoof" },
			"admitted-tedi",
		),
		{ name: "report.html", tediId: "admitted-tedi" },
	);
	assert.deepEqual(
		injectWorkflowToolIdentity(
			"tedix",
			"record_artifact",
			undefined,
			"admitted-tedi",
		),
		{ tediId: "admitted-tedi" },
	);
	assert.deepEqual(
		injectWorkflowToolIdentity(
			"source",
			"fetch",
			{ tediId: "input" },
			"admitted-tedi",
		),
		{ tediId: "input" },
	);
	assert.throws(
		() =>
			injectWorkflowToolIdentity(
				"cognitive",
				"record_artifact",
				["report.html"],
				"admitted-tedi",
			),
		/WORKFLOW_TOOL_ARGUMENTS_INVALID/,
	);
});

test("only an accepted pending tedi turn can trigger task polling", () => {
	const id = "tedi:5eed0038-0000-4000-8000-000000000038:run-1";
	const turn = {
		accepted: true,
		pending: true,
		task: { id, pollWith: "tasks/get" },
	};
	assert.equal(extractPendingTediTaskId(turn), id);
	assert.equal(extractPendingTediTaskId({ ...turn, pending: false }), null);
	assert.equal(extractPendingTediTaskId({ ...turn, accepted: false }), null);
	assert.equal(
		extractPendingTediTaskId({
			...turn,
			task: { ...turn.task, id: "foreign-task" },
		}),
		null,
	);
	assert.equal(
		extractPendingTediTaskId({ ...turn, task: { id, pollWith: "custom/get" } }),
		null,
	);
});

test("reserved MCP routes take precedence over app mappings", () => {
	const apps = { home: "home-app", kernel: "kernel-app", tedi: "tedi-app" };
	for (const [namespace, method, toolName] of [
		["home", "ask", "ask"],
		["home", "read_home_run", "home__read_home_run"],
		["kernel", "approve_plan_assignments", "kernel__approve_plan_assignments"],
		["tedi", "artifact_read_file", "operator__artifact_read_file"],
	] as const) {
		assert.deepEqual(
			resolveMcpTarget(namespace, method, apps, "acme-unified", "operator"),
			{
				slug: "acme-unified",
				toolName,
			},
		);
	}
	assert.throws(
		() => resolveMcpTarget("tedi", "artifact_read_file", apps, "acme-unified"),
		/MCP_TARGET_UNRESOLVED/,
	);
});

test("an app uses its mapping; an unmapped tool uses the caller's aggregate", () => {
	assert.deepEqual(
		resolveMcpTarget("cms", "content_list", { cms: "cms-app" }, "acme-unified"),
		{
			slug: "cms-app",
			toolName: "content_list",
		},
	);
	assert.deepEqual(resolveMcpTarget("my_app", "inspect", {}, "other-unified"), {
		slug: "other-unified",
		toolName: "my_app__inspect",
	});
});

test("only an own, nonempty string can supply an app mapping", () => {
	const inherited = Object.create({ example: "inherited-app" });
	for (const apps of [inherited, { example: "" }, { example: 42 }]) {
		assert.deepEqual(
			resolveMcpTarget("example", "inspect", apps, "acme-unified"),
			{
				slug: "acme-unified",
				toolName: "example__inspect",
			},
		);
	}
	const explicit = Object.assign(Object.create(null), {
		["__proto__"]: "explicit-app",
	});
	assert.deepEqual(
		resolveMcpTarget("__proto__", "inspect", explicit, "acme-unified"),
		{
			slug: "explicit-app",
			toolName: "inspect",
		},
	);
});

test("an installed provider's Code Mode alias is tried after the declared name", () => {
	assert.deepEqual(codeModeAppNamespaces("github_tedix", "github-tedix"), [
		"github_tedix",
		"github",
	]);
	assert.deepEqual(codeModeAppNamespaces("github", "github-tedix"), ["github"]);
	assert.deepEqual(
		codeModeAppNamespaces("planetscale_acme", "planetscale-acme"),
		["planetscale_acme"],
	);
});

test("Code Mode calls use syntax the provider hydrator recognizes", () => {
	assert.equal(
		buildCodeModeCallSource("acme_official_tedix", "search_products", {
			query: "monitor",
		}),
		'async () => await acme_official_tedix.search_products({"query":"monitor"})',
	);
	assert.equal(
		buildCodeModeCallSource("legacy_provider", "search-items", {}),
		'async () => await legacy_provider["search-items"]({})',
	);
	assert.throws(
		() => buildCodeModeCallSource("not-safe-provider", "search", {}),
		/MCP_CODEMODE_NAMESPACE_INVALID/,
	);
});

test("aggregate credential recovery requires a failed pre-action credential lookup", () => {
	const error =
		"Error: Connection credential not found. Ensure the provider is connected in Settings > Connections.";
	assert.equal(needsAggregateCredentialRecovery({ ok: false, error }), true);
	assert.equal(needsAggregateCredentialRecovery({ ok: true, error }), false);
	assert.equal(
		needsAggregateCredentialRecovery({
			ok: false,
			error: "provider rate limited",
		}),
		false,
	);
});

test("tool discovery prefers exact names and refuses ambiguous aliases", () => {
	const select = (...names: string[]) =>
		selectMcpToolNameFromList("content_list", {
			tools: names.map((name) => ({ name })),
		});
	assert.equal(select("cms__content_list", "content_list"), "content_list");
	assert.equal(select("cms__content_list"), "cms__content_list");
	assert.equal(select("cms__content_list", "docs__content_list"), null);
});

test("approval text is an error, never a successful tool value", () => {
	const body = JSON.stringify({
		result: {
			resultType: "input_required",
			requestState: "opaque-state",
			inputRequests: { approval: { method: "elicitation/create" } },
			content: [{ type: "text", text: "Approval required to commit." }],
		},
	});
	assert.throws(
		() => unwrapToolResult(body, "repo_commit"),
		(error: unknown) =>
			error instanceof McpInputRequiredError &&
			error.code === "MCP_INPUT_REQUIRED" &&
			error.message.includes("repo_commit") &&
			error.message.includes("NOT executed"),
	);
});

const encoder = new TextEncoder();

function openResponse(chunks: Uint8Array[], headers?: HeadersInit) {
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
		},
		cancel() {
			cancelled = true;
		},
	});
	return {
		response: new Response(body, { headers }),
		wasCancelled: () => cancelled,
	};
}

test("the body limit rejects oversized declarations and counts streamed bytes", async () => {
	const body = "café ✓"; // 6 characters, 9 bytes.
	assert.equal(await readBoundedMcpResponseText(new Response(body), 9), body);
	for (const [length, declaredBytes, receivedBytes] of [
		["9", 9, undefined],
		[undefined, undefined, 9],
		["4", 4, 9],
	] as const) {
		const headers =
			length === undefined ? undefined : { "content-length": length };
		const upstream = openResponse(
			[encoder.encode("café"), encoder.encode(" ✓")],
			headers,
		);
		await assert.rejects(
			() => readBoundedMcpResponseText(upstream.response, 8),
			(error: unknown) =>
				error instanceof McpUpstreamResponseTooLargeError &&
				error.code === "MCP_UPSTREAM_RESPONSE_TOO_LARGE" &&
				error.declaredBytes === declaredBytes &&
				error.receivedBytes === receivedBytes,
		);
		assert.equal(upstream.wasCancelled(), true, `Content-Length: ${length}`);
	}
}, 1_000);

const eventStream = "text/event-stream";
const progressEvent =
	'data: {"jsonrpc":"2.0","method":"notifications/progress"}';
const serverRequest = 'data: {"jsonrpc":"2.0","id":"server-1","method":"ping"}';

test("an open SSE stream finishes at its response, even across CRLF and UTF-8 boundaries", async () => {
	const contentType = `${eventStream}; charset=utf-8`;
	const result =
		'{"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"café ✓"}]}}';
	const frame = encoder.encode(
		`${progressEvent}\r\n\r\n${serverRequest}\r\n\r\ndata: ${result}\r\n\r\n`,
	);
	// Single-byte chunks split both CRLF delimiters and multibyte characters.
	const upstream = openResponse(
		Array.from(frame, (byte) => Uint8Array.of(byte)),
		{
			"content-type": contentType,
		},
	);
	const text = await readBoundedMcpResponseText(upstream.response);
	assert.equal(
		unwrapToolResult(unwrapMcpResponseBody(text, contentType), "ask"),
		"café ✓",
	);
	assert.equal(upstream.wasCancelled(), true);
}, 1_000);

test("the body limit also terminates an open SSE stream", async () => {
	const upstream = openResponse(
		[
			encoder.encode('data: {"jsonrpc":"2.0",'),
			encoder.encode('"id":9,"result":{}}\n\n'),
		],
		{ "content-type": eventStream },
	);
	await assert.rejects(
		() => readBoundedMcpResponseText(upstream.response, 30),
		(error: unknown) =>
			error instanceof McpUpstreamResponseTooLargeError &&
			error.receivedBytes === 44,
	);
	assert.equal(upstream.wasCancelled(), true);
}, 1_000);

test("SSE framing preserves a Home receipt containing literal field names", () => {
	const value = {
		run: { id: "home-run-1", status: "running" },
		userMessage: {
			content:
				'metadata: { producer: original }\ndata: literal\nevent: "quoted"',
		},
	};
	const result = JSON.stringify({
		content: [{ type: "text", text: "Working in background" }],
		structuredContent: value,
	});
	const frame = [
		": heartbeat",
		"event: message",
		'data: {"result":',
		`data: ${result}}`,
		"",
		"",
	].join("\r");
	assert.deepEqual(
		unwrapToolResult(unwrapMcpResponseBody(frame, "Text/Event-Stream"), "ask"),
		value,
	);

	for (const contentType of [
		null,
		"application/json",
		"text/event-stream-other",
	]) {
		assert.equal(unwrapMcpResponseBody(frame, contentType), frame);
	}
	const json = `{"result":${result}}`;
	assert.deepEqual(
		unwrapToolResult(unwrapMcpResponseBody(json, "application/json"), "ask"),
		value,
	);
});

test("SSE distinguishes a protocol error from progress and malformed data", async () => {
	const prefix = `${progressEvent}\n\n`;
	const error =
		'{"jsonrpc":"2.0","id":8,"error":{"code":-32603,"message":"metadata: provider error"}}';
	const upstream = openResponse(
		[encoder.encode(`${prefix}data: ${error}\n\n`)],
		{
			"content-type": eventStream,
		},
	);
	const text = await readBoundedMcpResponseText(upstream.response);
	assert.throws(
		() => unwrapToolResult(unwrapMcpResponseBody(text, eventStream), "ask"),
		/MCP tool error -32603: metadata: provider error/,
	);
	assert.throws(
		() => unwrapMcpResponseBody(prefix, eventStream),
		/without a JSON-RPC response/,
	);
	assert.throws(
		() => unwrapMcpResponseBody(`${prefix}data: broken\n\n`, eventStream),
		SyntaxError,
	);
}, 1_000);

test("tool errors retain provider detail and non-JSON replies remain intact", () => {
	const body = JSON.stringify({
		result: {
			isError: true,
			content: [{ type: "text", text: "data: rejected" }],
		},
	});
	assert.throws(
		() => unwrapToolResult(body, "ask"),
		/MCP tool error: data: rejected/,
	);
	assert.equal(
		unwrapToolResult("not json data: intact", "ask"),
		"not json data: intact",
	);
});

test("recorded activity keeps canonical tedi task IDs and rejects unrelated links", () => {
	const taskId = "tedi:tedi-1:run:with:colons";
	assert.deepEqual(recordedTediTask({ task: { id: taskId } }, "tedi-1"), {
		taskId,
		runId: "run:with:colons",
	});
	assert.deepEqual(recordedTediTask({ run_id: "settled-run" }, "tedi-1"), {
		taskId: "tedi:tedi-1:settled-run",
		runId: "settled-run",
	});
	for (const result of [
		{ conversationId: "not-a-run" },
		{ task: { id: "tedi:other-tedi:run" } },
		{ taskId: "tedi:tedi-1:" },
		{ run_id: " " },
		{ run_id: "x".repeat(513) },
		{ task: { id: taskId }, run_id: "other-run" },
		{ taskId: "run-1", run_id: "other-run" },
	]) {
		assert.equal(
			recordedTediTask(result, "tedi-1"),
			null,
			JSON.stringify(result),
		);
	}
});
