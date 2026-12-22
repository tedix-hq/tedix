import { TediWorkspaceConnector } from "./durable-codemode";
import { bindModernMcpRequest } from "@tedix/mcp-shared/protocol";
import assert from "node:assert/strict";
import { tediDo } from "../test/tedi-do";
import { isReadTierCallable } from "./durable-codemode-contracts";
import { validateDurableCodeSource } from "./durable-codemode-policy";
import {
	encodeTediMcpCaller,
	TEDI_MCP_AUTH_CONTEXT_HEADER,
} from "./mcp-authorization";
import { type AgentMcpTools, handleMcp } from "./mcp-mount";

const code = "async () => { return await mcp.search_tools({ query: 'x' }); }";
assert.match(
	validateDurableCodeSource(
		"async () => { const mcp = await mcp.call_tool({ name: 'x' }); return mcp; }",
	).error ?? "",
	/Do not shadow the mcp sandbox namespace/,
);

// call_read_tool trusts only the server's catalog row for the exact callable.
{
	const callable = "work.list_work_items";
	const readRow = {
		callable,
		_meta: { "com.tedix/policy": { riskTier: "read" } },
	};
	const writeRow = {
		callable,
		_meta: { "com.tedix/policy": { riskTier: "bounded_write" } },
	};
	const unrelated = { ...readRow, callable: "work.list_work_item" };
	assert.equal(isReadTierCallable([unrelated, readRow], callable), true);
	assert.equal(isReadTierCallable({ results: [readRow] }, callable), true);
	for (const rows of [
		[unrelated],
		[writeRow],
		[{ callable }],
		[readRow, writeRow],
		null,
	]) {
		assert.equal(
			isReadTierCallable(rows, callable),
			false,
			JSON.stringify(rows),
		);
	}
}

// Valid source reaches the durable runtime through the model's execution tool.
{
	const executed: unknown[] = [];
	const agent = tediDo({
		state: {},
		computerEnvironment: () => ({ selected: async () => null }),
		async getDurableCodemodeRuntime() {
			return {
				async execute(request: unknown) {
					executed.push(request);
					return { status: "completed", executionId: "", result: 1 };
				},
			};
		},
		computerCodeRouting: { record: async () => {} },
	});
	const scope = { kind: "conversation", key: "main" };
	const tools = agent.durableCodemodeAiTools(scope, null);
	await tools.run_durable_code.execute(
		{ code },
		{ toolCallId: "t", messages: [] },
	);
	assert.deepEqual(executed, [{ code }]);
}

// Search, describe, and recovery are discoverable by an MCP client.
{
	const method = "tools/list";
	const { headers, params } = bindModernMcpRequest(
		method,
		{},
		{ clientName: "test" },
	);
	const response = await handleMcp(
		new Request("https://cto.tedi.tedix.dev/mcp", {
			method: "POST",
			headers: {
				...headers,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				[TEDI_MCP_AUTH_CONTEXT_HEADER]: encodeTediMcpCaller({
					method: "service",
					principalId: "service-1",
					principalType: "service",
					scopes: ["tedi:admin"],
				}),
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		}),
		"cto",
		{
			searchDurableCode: async () => ({}),
			describeDurableCode: async () => ({}),
			recoverCodeExecution: async () => {
				throw new Error("Discovery must not recover an execution");
			},
		} as unknown as AgentMcpTools,
	);
	const listed = (await response.json()) as {
		result?: { tools?: Array<{ name: string }> };
	};
	const names = listed.result?.tools?.map((tool) => tool.name) ?? [];
	for (const name of [
		"search_durable_code",
		"describe_durable_code",
		"recover_code_execution",
	]) {
		assert.ok(
			names.includes(name),
			`Missing ${name}: ${JSON.stringify(listed)}`,
		);
	}
}

{
	const calls: unknown[] = [];
	const connector = Object.create(TediWorkspaceConnector.prototype);
	const unguarded = async () => {
		throw new Error("Writes and rollback must be guarded by the storage owner");
	};
	connector.workspace = {
		readFile: unguarded,
		writeFile: unguarded,
		deleteFile: unguarded,
		writeReversibleFile: async (...args: unknown[]) => {
			calls.push(["write", ...args]);
			return { previousContent: "prior" };
		},
		restoreFile: async (...args: unknown[]) => {
			calls.push(["restore", ...args]);
		},
	};
	const write = connector.tools().write_file;
	const input = { path: "note.txt", content: "approved" };
	const receipt = await write.execute(input);
	await write.revert(input, receipt);
	assert.deepEqual(calls, [
		["write", "note.txt", "approved"],
		["restore", "note.txt", "approved", "prior"],
	]);
	await assert.rejects(write.revert(input, {}), /Missing prior/);
	delete connector.workspace.writeReversibleFile;
	delete connector.workspace.restoreFile;
	await assert.rejects(write.execute(input), /owner-guarded reversible/);
	await assert.rejects(
		write.revert(input, { previousContent: null }),
		/owner-guarded rollback/,
	);
}

// Exercise the browser's loader bridge with the installed executor and a fake entrypoint.
{
	const bunTestModule = "bun:test";
	const { mock } = await import(bunTestModule);
	const { createBrowserRuntime } = await import("agents/browser/ai");
	const { DynamicWorkerExecutor } = await import("@cloudflare/codemode");
	let browserLoader: WorkerLoader | undefined;
	const events: Record<string, unknown>[] = [];
	const originalLog = console.log;
	let manifest: WorkerLoaderWorkerCode | undefined;
	let fail = false;
	const nativeError = new Error("fictional native refusal");
	const entrypoint = {
		evaluate: async () => ({ result: 7, logs: [] }),
		[Symbol.dispose]() {},
	};
	const stub = { getEntrypoint: () => entrypoint, dispose() {} };
	const loader = {
		load(workerCode: WorkerLoaderWorkerCode) {
			if (fail) throw nativeError;
			manifest = workerCode;
			return stub;
		},
		get() {
			throw new Error("Browser execution must load an anonymous worker");
		},
	};
	mock.module("agents/browser/ai", () => ({
		createBrowserRuntime: (
			options: Parameters<typeof createBrowserRuntime>[0],
		) => {
			browserLoader = options.loader;
			return createBrowserRuntime(options);
		},
	}));
	console.log = (value: unknown) => events.push(JSON.parse(String(value)));
	try {
		const ctx = {
			exports: { CodemodeRuntime: class {} },
			facets: { get: () => ({}) },
		};
		const browser = {
			fetch() {
				throw new Error("no browser execution");
			},
		};
		const agent = tediDo({ ctx, env: { BROWSER: browser, LOADER: loader } });
		agent.getBrowserSession();
		assert.ok(browserLoader);
		const executor = new DynamicWorkerExecutor({
			loader: browserLoader,
			timeout: 1000,
		});
		await executor.execute("async () => 7", []);
		assert.deepEqual(manifest?.compatibilityFlags, ["nodejs_compat"]);
		assert.equal(manifest?.globalOutbound, null);
		fail = true;
		assert.throws(
			() => browserLoader!.load(manifest!),
			(error) => error === nativeError,
		);
		assert.deepEqual(
			events
				.filter(
					(event) =>
						event.surface === "tedi_browser_code" &&
						event.reason === "tedi_browser_authored_invocation",
				)
				.map((event) => event.phase),
			["attempted", "returned", "attempted", "threw"],
		);
	} finally {
		console.log = originalLog;
		mock.module("agents/browser/ai", () => ({
			createBrowserRuntime,
		}));
	}
}
