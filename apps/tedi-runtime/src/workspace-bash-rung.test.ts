import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
	chatTurnProbe,
	MCP_FACET_TURN_INPUT,
	mcpFacetTurnProbe,
	nativeToolMarkers,
	tediDo,
} from "../test/tedi-do";
import { facetContext } from "../test/facet";
import { workspaceToolGuidance } from "./runtime-tool-guidance";
import type { ComputerWorkspaceScope } from "./computer-workspace-scope";

// Bun's module mock, without depending on bun:test's type declarations.
const { mock } = createRequire(import.meta.url)("bun:test") as {
	mock: { module(name: string, factory: () => Record<string, unknown>): void };
};

// Computer's worker-shell backend needs a real Worker Loader; record how the
// runtime registers it instead.
const shellBackends: Array<Record<string, unknown>> = [];
mock.module("@cloudflare/computer/backends/worker-shell", () => ({
	WorkerShellBackend: class {
		constructor(options: Record<string, unknown>) {
			shellBackends.push(options);
		}
		async connect() {
			return { rpc: {}, sync: "none", close: async () => {} };
		}
	},
}));
const { COMPUTER_ISOLATE_BACKEND_ID, createTediWorkspaceVfs } =
	await import("./computer-workspace-vfs");
const { TediComputerWorkspaceDO } = await import("./computer-workspace-do");
const { ScopedComputerWorkspace } = await import("./computer-workspace-scope");

// --- the durable Workspace registers one default-deny isolate backend ---
{
	const ctx = facetContext();
	const events: Record<string, unknown>[] = [];
	const originalLog = console.log;
	const stub = {
		getEntrypoint() {
			throw new Error("the loader entrypoint must not run during registration");
		},
	};
	const shellName = "fictional-stable-shell";
	const callback = () => {
		throw new Error("the native loader must decide when to call the factory");
	};
	const loader = {
		get(name: string, getCode: unknown) {
			assert.equal(this, loader);
			assert.equal(name, shellName);
			assert.equal(getCode, callback);
			return stub;
		},
	};
	const execution = {
		ctx: ctx as never,
		loader,
		workspace: { binding: "TEDI_COMPUTER_WORKSPACE", id: "ws-1" },
	};
	const storage = ctx.storage as never;
	assert.equal(
		createTediWorkspaceVfs(storage).runtime.backends().length,
		0,
		"no execution, no shell backend",
	);
	console.log = (value: unknown) => events.push(JSON.parse(String(value)));
	try {
		const workspace = createTediWorkspaceVfs(storage, { execution });
		assert.equal(
			shellBackends.length,
			0,
			"shell stays unloaded until connection",
		);
		await workspace.ready(COMPUTER_ISOLATE_BACKEND_ID);
		assert.equal(shellBackends.length, 1);
		const options = shellBackends[0]!;
		assert.deepEqual(options.egress, { mode: "none" });
		assert.equal(options.workspace, execution.workspace);
		assert.equal(events.length, 0);
		const passedLoader = options.loader as typeof loader;
		assert.equal(passedLoader.get(shellName, callback), stub);
		assert.equal(
			"load" in passedLoader,
			false,
			"diagnostics must not add anonymous loading to a named-only loader",
		);
		assert.deepEqual(
			events,
			["attempted", "returned"].map((phase) => ({
				event: "tedix.dynamic_worker.loader_call",
				version: 1,
				surface: "tedi_workspace_shell",
				reason: "tedi_workspace_shell_invocation",
				method: "get",
				identity: "named",
				phase,
			})),
		);
	} finally {
		console.log = originalLog;
	}
}

// --- scoped Computer tools act on the captured workspace capability ---
{
	const namespace = {
		idFromName: (name: string) => ({ toString: () => name }),
		get: () => ({}),
	};
	const scope = new ScopedComputerWorkspace(
		namespace as never,
		{},
		{ kind: "delegated-run", key: "run-1" },
		"owner-1",
		async () => "tedi-1",
	);
	const path = "/workspace/notes.md";
	scope.surface.fs.stat = async (file) => {
		assert.equal(file, path);
		return {
			name: "notes.md",
			inode: 1,
			isFile: true,
			isDirectory: false,
			isSymbolicLink: false,
			mode: 0o100644,
			size: 8,
			mtime: 0,
		};
	};
	scope.surface.fs.readFile = (async (file: string) => {
		assert.equal(file, path);
		return new Blob(["contents"]).stream();
	}) as typeof scope.surface.fs.readFile;
	const result = await (scope.tools().read as { execute: Function }).execute(
		{ path },
		{ toolCallId: "c", messages: [] },
	);
	assert.match(result.content, /contents/);
}

// --- the scoped Computer DO exposes its Workspace stub only once initialized ---
{
	const host = new (TediComputerWorkspaceDO as unknown as new (
		ctx: unknown,
		env: unknown,
	) => Record<string, any>)(facetContext(), { LOADER: {} });
	await assert.rejects(
		host.__getWorkspaceStub(),
		/Computer workspace is not initialized/,
	);
	await host.initialize({
		ownerId: "owner-1",
		tediId: "tedi-1",
		scope: "run:1",
	});
	const stub = { workspace: "stub" };
	let ready = false;
	host.workspace = {
		ready: async () => void (ready = true),
		stub: () => stub,
	};
	assert.equal(await host.__getWorkspaceStub(), stub);
	assert.equal(ready, true);
}

{
	const guidance = workspaceToolGuidance({ supervised: true });
	assert.match(guidance, /Use absolute paths with Computer file tools/i);
	assert.match(guidance, /Scratch files start in \/workspace/);
	assert.match(guidance, /\/workspace\/\.r2 identity snapshot is read-only/);
	assert.doesNotMatch(guidance, /The \.r2\/ prefix/);
}

// Every turn host composes files, Git and snapshots from the ONE scoped
// composer, with its own scope and Work context.
{
	const composed: Array<[string, ComputerWorkspaceScope, unknown]> = [];
	const composer =
		(host: string) => (scope: ComputerWorkspaceScope, context: unknown) => {
			composed.push([host, scope, context]);
			return {};
		};
	const binding = {
		runId: "run-1",
		conversationId: "c",
		platform: { setEpisodeTrace() {} },
	};
	const native = tediDo({
		env: {},
		state: {},
		activeTurnBinding: null,
		...nativeToolMarkers(),
		workspaceAiTools: composer("native"),
	});
	native.getTools({ kind: "conversation", key: "main" }, binding);
	const setup = mcpFacetTurnProbe({
		fields: { workspaceAiTools: composer("mcp") },
	});
	await setup.prepareMcpFacetTurn({
		...MCP_FACET_TURN_INPUT,
		workItemId: "w-1",
		homeRunId: "h-1",
	});
	const sse = chatTurnProbe({ fields: { workspaceAiTools: composer("sse") } });
	await sse.run({ text: "hello", sessionKey: "session-sse" });
	const email = tediDo({
		env: {},
		state: { tediId: "tedi-1", slug: "acme" },
		mcpRuntime: null,
		async getMcpRuntime() {
			return null;
		},
		async getPlatformClient() {
			return null;
		},
		...nativeToolMarkers(),
		workspaceAiTools: composer("email"),
		effectiveStepCeiling: () => 8,
		async runConversationFacetTurn() {
			return { assistantText: "ok", turnError: null };
		},
	});
	await email.completeEmailTurn({
		system: "SYSTEM",
		sessionKey: "email:thread-1",
		runId: "run-1",
		inboundEmail: {},
		payload: { from: "a@example.com", subject: "Hi", threadId: "thread-1" },
		guardedUserText: "hello",
		userTs: 1,
	});
	const computerEnvironment = tediDo({
		workspaceAiTools: composer("environment"),
		computerEnvironment: () => ({}),
	});
	computerEnvironment.workstationAiTool(
		{ kind: "operator", key: "direct-control" },
		null,
	);

	assert.deepEqual(
		composed.map(([host, scope]) => [host, scope]),
		[
			["native", { kind: "conversation", key: "main" }],
			["mcp", { kind: "delegated-run", key: "w-1" }],
			["sse", { kind: "conversation", key: "session-sse" }],
			["email", { kind: "conversation", key: "email:thread-1" }],
			["environment", { kind: "operator", key: "direct-control" }],
		],
	);
	assert.equal(
		composed[0]?.[2],
		binding,
		"native tools carry the turn's Work context",
	);
}
