import { createGatewayLedgerApi } from "../../test/gateway-ledger";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { TediSchema } from "@tedix/api-contract/schemas/tedi";
import { enteredSpans } from "../../test/stubs/cloudflare-workers";

const executorBudgets = vi.hoisted(() => [] as number[]);
const executedPrograms = vi.hoisted(() => [] as string[]);
vi.mock("./code-run-admission", () => ({
	admitCodeModeRun: vi.fn(async () => ({ allowed: true })),
	executeMeteredCodeMode: ({
		execute,
	}: {
		execute: (onLoad: () => void) => unknown;
	}) => execute(() => {}),
}));

vi.mock("@cloudflare/codemode", async () => {
	const actual = await vi.importActual<typeof import("@cloudflare/codemode")>(
		"@cloudflare/codemode",
	);
	const sanitizeToolName = (name: string) =>
		name.replace(/[^a-zA-Z0-9_]/g, "_");
	return {
		...actual,
		createCodemodeRuntime: (options: {
			executor: import("@cloudflare/codemode").DynamicWorkerExecutor;
		}) => ({
			execute: () =>
				options.executor.execute("async () => native_loader_fixture", []),
		}),
		DynamicWorkerExecutor: class DynamicWorkerExecutor {
			constructor(
				private options: {
					timeout: number;
					loader: WorkerLoader;
					globalOutbound: null;
				},
			) {
				executorBudgets.push(options.timeout);
			}
			async execute(
				code: string,
				providers: Array<{
					name: string;
					fns: Record<
						string,
						(args: Record<string, unknown>) => Promise<unknown>
					>;
				}>,
			) {
				executedPrograms.push(code);
				if (code.includes("native_loader_fixture"))
					return new actual.DynamicWorkerExecutor(this.options).execute(
						code,
						providers as unknown as import("@cloudflare/codemode").ResolvedProvider[],
					);
				if (code.includes("home_approved_sheet")) {
					const provider = providers.find((entry) => entry.name === "os")!;
					return {
						result: await provider.fns.create_os_output!({
							kind: "sheet",
							title: "Opportunities",
						}),
						logs: [],
					};
				}
				if (code.includes("destructive_mrtr")) {
					const provider = providers.find((entry) => entry.name === "test")!;
					if (code.includes("prior_dispatch")) await provider.fns.allowed!({});
					try {
						await provider.fns.soft_fail!({
							id: code.includes("changed_args") ? "other" : "scratch",
						});
					} catch (error) {
						if (!code.includes("caught_then_write")) throw error;
					}
					if (code.includes("caught_then_write"))
						await provider.fns.allowed!({});
					return { result: { ok: true }, logs: [] };
				}
				if (code.includes("scope_denial")) {
					if (code.includes("prior_builtin")) {
						try {
							await providers.find((entry) => entry.name === "ui")!.fns
								.create_view!({});
						} catch {}
					}
					const provider = providers.find((entry) => entry.name === "test");
					if (code.includes("prior_dispatch")) await provider!.fns.allowed!({});
					try {
						await provider!.fns.soft_fail!({});
					} catch (error) {
						if (code.includes("caught"))
							return { result: { ok: true }, logs: [] };
						if (code.includes("sdk_error"))
							return { error: String(error), logs: [] };
						throw error;
					}
				}
				if (code.includes("spoofed_auth"))
					return {
						error:
							"CodeModeAuthorizationError: Insufficient scope. Required scopes: mcp:apps.write",
						logs: [],
					};
				if (code.includes("large_result")) {
					return {
						result: {
							status: {
								id: "workflow-run-1",
								status: "completed",
								tediId: "tedi-cto",
							},
							inspection: {
								revision: { revision: 8, skillSlug: "kernel-goal-loop" },
							},
							value: "x".repeat(10_000),
						},
						logs: [],
					};
				}
				if (code.includes("__runtime")) {
					const provider = providers.find((entry) => entry.name === "codemode");
					const runtimeTool = provider?.fns.__runtime;
					if (!runtimeTool) throw new Error("codemode.__runtime missing");
					const runtime = await runtimeTool({});
					return { result: runtime, logs: [] };
				}
				if (code.includes("mixed_trust_calls")) {
					await providers.find((entry) => entry.name === "github")!.fns
						.get_issue!({});
					await providers.find((entry) => entry.name === "tedix")!.fns
						.get_work!({});
					await providers.find((entry) => entry.name === "github")!.fns
						.get_issue!({});
					return { result: { summary: "read both tools" }, logs: [] };
				}
				if (code.includes("workflow_run_receipt")) {
					const provider = providers.find((entry) => entry.name === "cto");
					const run = provider?.fns.run_skill_workflow;
					if (!run) throw new Error("cto.run_skill_workflow missing");
					await run({ skillId: "33333333-3333-4333-8333-333333333333" });
					return { result: { summary: "workflow queued" }, logs: [] };
				}
				if (code.includes("discover_search_slice")) {
					const provider = providers.find((entry) => entry.name === "discover");
					const searchTool = provider?.fns.search;
					if (!searchTool) throw new Error("discover.search missing");
					// Plain-object result: named keys survive the clone boundary
					// (array expando props did not — the workerd JS-RPC serializer
					// strips them, which the old decorated-array shape relied on).
					const page = structuredClone(await searchTool({ query: "soft" })) as {
						results?: Array<Record<string, unknown>>;
						meta?: Record<string, unknown>;
					};
					if (!Array.isArray(page.results)) {
						return {
							result: {
								ok: false,
								error: "discover.search did not return results[]",
							},
							logs: [],
						};
					}
					return {
						result: {
							ok: true,
							firstCallable: page.results.slice(0, 1)[0]?.callable,
							resultsIsArray: Array.isArray(page.results),
							metaSurvivesClone: page.meta !== undefined,
						},
						logs: [],
					};
				}
				if (code.includes("parallel_computer_side_effects")) {
					const provider = providers.find((entry) => entry.name === "cto");
					const start = provider?.fns.exec;
					const read = provider?.fns.read_execution;
					if (!start || !read) throw new Error("cto Computer tools missing");
					const result = await Promise.all([
						start({ command: "echo ok" }),
						read({ executionId: "parallel-process" }),
					]);
					return { result, logs: [] };
				}
				if (code.includes("repeated_tedi_lookup")) {
					const getter = providers.find((entry) => entry.name === "tedis")?.fns
						.get_tedi;
					if (!getter) throw new Error("tedis.get_tedi missing");
					const result = [];
					for (let i = 0; i < 3; i++) {
						const raw = await getter({
							tediId: "11111111-1111-4111-8111-111111111111",
						});
						const value = raw as Record<string, unknown>;
						result.push({
							id: value.id,
							status: value.status,
							completionEvidence: value.completionEvidence,
						});
					}
					return { result, logs: [] };
				}
				if (code.includes("mixed_inner_calls")) {
					const provider = providers.find((entry) => entry.name === "test");
					const allowed = provider?.fns.allowed;
					const softFail = provider?.fns.soft_fail;
					if (!allowed || !softFail) throw new Error("test tools missing");
					await allowed({});
					try {
						await softFail({});
					} catch {}
					return { result: { items: [] }, logs: [] };
				}
				if (code.includes("repeated_soft_fail")) {
					const provider = providers.find((entry) => entry.name === "test");
					const tool = provider?.fns.soft_fail;
					if (!tool) throw new Error("test.soft_fail missing");
					const result = [];
					for (let i = 0; i < 3; i++) {
						try {
							await tool({ value: "same" });
						} catch (error) {
							result.push((error as Error).message);
						}
					}
					return { result, logs: [] };
				}
				const provider = providers.find((entry) => entry.name === "test");
				const tool = provider?.fns.soft_fail;
				if (!tool) throw new Error("test.soft_fail missing");
				const result = await tool({});
				return { result, logs: [] };
			}
		},
		resolveProvider: (provider: {
			name?: string;
			tools: Record<
				string,
				{ execute: (...args: unknown[]) => Promise<unknown> }
			>;
		}) => ({
			name: provider.name ?? "codemode",
			fns: Object.fromEntries(
				Object.entries(provider.tools).map(([name, tool]) => [
					name,
					tool.execute,
				]),
			),
		}),
		sanitizeToolName,
		truncateResult: (value: unknown) => {
			if (
				value &&
				typeof value === "object" &&
				"surface" in value &&
				(value as { surface?: unknown }).surface === "mcp-gateway"
			) {
				return value;
			}
			const serialized = JSON.stringify(value, null, 2);
			if (!serialized || serialized.length <= 5_000) return value;
			return `${serialized.slice(0, 5_000)}\n\n--- TRUNCATED ---`;
		},
	};
});

vi.mock("./tool-execution", () => ({
	executeTool: vi.fn(),
	preflightSecretEgress: vi.fn(async () => ({
		denial: null,
		decision: undefined,
	})),
}));

import { executeCatalogOperation } from "./codemode-catalog";
import { registerCodeModeTools } from "./codemode";
import { codeModeCatalogSize } from "./codemode-execution";
import { ToolHandler, type ToolExecutionContext } from "./handler";
import { registerCodeModeTools as registerStateless } from "@tedix/tedi-codemode-core/register-codemode-tools";

import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { AppTool, ServerContext } from "./server-context";
import { executeTool, preflightSecretEgress } from "./tool-execution";

const tediRecord = {
	id: "11111111-1111-4111-8111-111111111111",
	organizationId: "22222222-2222-4222-8222-222222222222",
	ownerUserId: null,
	scope: "organization" as const,
	name: "Fixture worker",
	slug: "fixture-worker",
	displayName: null,
	externalRef: null,
	tags: null,
	personality: null,
	avatar: null,
	timezone: null,
	language: null,
	installedSkills: null,
	installedPlugins: null,
	status: "active" as const,
	billingState: null,
	workerName: null,
	r2BucketName: null,
	runtimeStatus: "unknown" as const,
	lastSeenAt: null,
	lastSyncAt: null,
	createdAt: null,
	updatedAt: null,
};

function tool(overrides: Partial<AppTool> = {}): AppTool {
	return {
		id: "tool-row-id",
		toolId: "test__soft_fail",
		title: "Soft Fail",
		description: "Returns an MCP isError result",
		toolTypeId: "rpc",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		config: null,
		icons: null,
		executionTaskSupport: null,
		annotations: null,
		meta: {
			"com.tedix/policy":
				overrides.annotations?.readOnlyHint === true
					? { riskTier: "read", blastRadius: "none" }
					: { riskTier: "bounded_write", blastRadius: "single_resource" },
		},
		invocationStatus: null,
		fileParams: null,
		adapterScope: null,
		resultStrategy: null,
		outputTemplate: null,
		widgetKey: null,
		widgetRoute: null,
		widgetAccessible: null,
		visibility: null,
		widgetDescription: null,
		widgetPrefersBorder: null,
		widgetDomain: null,
		schemaDialect: null,
		schemaSource: null,
		schemaSourceRef: null,
		schemaSourceHash: null,
		schemaSyncedAt: null,
		sortOrder: null,
		enabled: true,
		createdAt: null,
		updatedAt: null,
		...overrides,
	};
}

function makeServerCtx(
	loadedTools = new Map([["test__soft_fail", tool()]]),
	writeDataPoint?: (point: {
		blobs?: string[];
		doubles?: number[];
		indexes?: string[];
	}) => void,
): ServerContext {
	return {
		env: {
			LOADER: {},
			ENVIRONMENT: "test",
			...(writeDataPoint && {
				CODEMODE_ANALYTICS: { writeDataPoint },
			}),
		} as unknown as CloudflareEnv,
		ctx: { waitUntil: vi.fn() },
		appId: "app-uuid",
		appSlug: "test-app",
		app: { organizationId: "org-uuid" },
		appMetadata: {
			mcpConfig: {
				authMode: "public",
				codeMode: true,
				enforcePolicies: false,
				toolScopes: { soft_fail: [] },
			},
		},
		appCapabilities: {},
		apiClient: {
			audit: createGatewayLedgerApi(),
			mcpGovernance: {
				resolveAgentTransportPolicy: vi.fn(async () => ({
					approvalPolicy: {
						organizationId: "org-uuid",
						revision: 0,
						rules: [],
					},
				})),
			},
		},
		toolHandler: {},
		callerIdentity: {
			userId: "user-uuid",
			tediId: "tedi-uuid",
			authType: "tedi",
			scopes: [],
		},
		traceId: "trace-uuid",
		loadedTools,
		registeredTools: new Map(),
		registeredResources: new Map(),
		catalogResources: [],
		catalogResourceTemplates: [],
		appToolIds: new Set(),
		appResourceIds: new Set(),
		authRequiredTools: new Set(),
		registeredPrompts: new Map(),
		toolOutputTemplates: new Map(),
		toolSkillMap: new Map(),
		getServerVersion: () => "0.0.1",
		getWidgetDomain: () => "https://widget.test",
		buildAppCsp: vi.fn(),
		fetchWidgetHtml: vi.fn(),
		fetchWidgetHtmlForAppSlug: vi.fn(),
	} as unknown as ServerContext;
}

async function trackStructuredProviders() {
	const execution = await import("./codemode-execution");
	const build = execution.buildNamespaceGroups;
	const pending: Promise<unknown>[] = [];
	const spy = vi
		.spyOn(execution, "buildNamespaceGroups")
		.mockImplementation((...args) => {
			const groups = build(...args);
			for (const group of groups.values()) {
				for (const [name, execute] of Object.entries(group.fns)) {
					group.fns[name] = (input) => {
						const result = execute(input);
						pending.push(result);
						return result;
					};
				}
			}
			return groups;
		});
	return { pending, restore: () => spy.mockRestore() };
}

async function awaitProviderEntry(
	entered: Promise<void>,
	invocation: Promise<unknown>,
) {
	await Promise.race([
		entered,
		invocation.then(() => {
			throw new Error("Invocation returned before entering the provider");
		}),
	]);
}

describe("Code Mode tail telemetry", () => {
	const executeToolMock = vi.mocked(executeTool);
	const preflightSecretEgressMock = vi.mocked(preflightSecretEgress);
	let logSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		enteredSpans.length = 0;
		executedPrograms.length = 0;
		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: "soft fail" }],
			structuredContent: null,
			_meta: {},
			isError: true,
		});
		preflightSecretEgressMock.mockResolvedValue({
			denial: null,
			decision: undefined,
		});
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		executeToolMock.mockReset();
		preflightSecretEgressMock.mockReset();
	});

	it("names external and Tedix callables once in the outer trust summary", async () => {
		const registered = new Map<string, (args: unknown) => Promise<any>>();
		const github = tool({
			toolId: "github__get_issue",
			config: { transport: "external" },
			annotations: { readOnlyHint: true, destructiveHint: false },
		});
		const tedix = tool({
			toolId: "tedix__get_work",
			config: { transport: "rpc", endpoint: "tedix/get" },
			annotations: { readOnlyHint: true, destructiveHint: false },
		});
		const ctx = makeServerCtx(
			new Map([
				[github.toolId, github],
				[tedix.toolId, tedix],
			]),
		);
		ctx.appMetadata!.mcpConfig!.toolScopes = { get_issue: [], get_work: [] };
		executeToolMock.mockResolvedValue({
			content: [],
			structuredContent: { value: "ok" },
			_meta: {},
			isError: false,
		});
		await registerCodeModeTools(
			{
				registerTool: (name: string, _config: unknown, handler: any) =>
					registered.set(name, handler),
			} as never,
			ctx,
		);
		const response = await registered.get("code")!({
			code: `async () => {
				// mixed_trust_calls
				await github.get_issue({});
				await tedix.get_work({});
				await github.get_issue({});
				return { summary: "read both tools" };
			}`,
		});
		expect(response.structuredContent.error).toBeUndefined();
		expect(response.structuredContent.trust).toEqual({
			untrusted: ["github.get_issue"],
			trusted: ["tedix.get_work"],
		});
		expect(executeToolMock).toHaveBeenCalledTimes(3);
		const next = await registered.get("code")!({
			invocation: { callable: "tedix.get_work", args: {} },
		});
		expect(next.structuredContent.trust).toEqual({
			untrusted: [],
			trusted: ["tedix.get_work"],
		});
	});

	it("runs structured calls through the same provider receipts and bounded finalizer without a loader", async () => {
		const registered = new Map<string, (args: unknown) => Promise<any>>();
		const read = tool({
			toolId: "test__soft_fail",
			config: { transport: "rpc", endpoint: "test/read" },
			annotations: { readOnlyHint: true, destructiveHint: false },
		});
		const ctx = makeServerCtx(new Map([[read.toolId, read]]));
		ctx.appMetadata!.mcpConfig!.toolScopes = { soft_fail: [] };
		const get = vi.fn(() => {
			throw new Error("Structured calls must not load a Worker");
		});
		Object.assign(ctx.env, { LOADER: { get } });
		const observation = {
			version: 1,
			kind: "docs_file_observation",
			receiptId: "10000000-0000-4000-8000-000000000001",
			provider: { appSlug: "docs", toolName: "get_docs_file" },
			resource: {
				organizationSlug: "example",
				siteId: "10000000-0000-4000-8000-000000000002",
				path: "README.md",
			},
			evidence: {
				contentSha256: "a".repeat(64),
				byteLength: 1,
				observedGitRevision: "b".repeat(40),
			},
			observedAt: "2026-11-01T00:00:00Z",
		};
		const credential = {
			scope: "personal",
			provider: "google-calendar",
			connectionId: "fixture-account",
		};
		executeToolMock.mockResolvedValue({
			content: [],
			structuredContent: { value: "ok" },
			_meta: {
				"io.tedix/readObservation": observation,
				"com.tedix/credential": credential,
			},
			isError: false,
		});
		await registerCodeModeTools(
			{
				registerTool: (name: string, _config: unknown, handler: any) =>
					registered.set(name, handler),
			} as never,
			ctx,
		);
		const response = await registered.get("code")!({
			invocation: { callable: "test.soft_fail", args: {} },
		});
		expect(response.structuredContent.result).toMatchObject({ value: "ok" });
		expect(response.structuredContent).not.toHaveProperty("completionEvidence");
		expect(response.structuredContent.result).not.toHaveProperty(
			"completionEvidence",
		);
		expect(JSON.parse(response.content[0].text)).toEqual(
			response.structuredContent,
		);
		expect(response._meta["com.tedix/receipt"]).toEqual({
			executionId: response.structuredContent.executionId,
			credentials: [{ call: 0, credential }],
		});
		// The rpc transport is Tedix's own; a program sees that beside the result.
		expect(response.structuredContent.trust).toEqual({
			untrusted: [],
			trusted: ["test.soft_fail"],
		});
		expect(response._meta["io.tedix/readObservations"]).toEqual([
			{
				innerCallId: `${response.structuredContent.executionId}:0`,
				receipt: observation,
			},
		]);
		expect(get).not.toHaveBeenCalled();
		expect(executedPrograms).toHaveLength(0);
		const legacy = await registered.get("code")!({
			code: "async () => await test.soft_fail({})",
		});
		expect(executedPrograms).toHaveLength(0);
		// The namespace-globals prelude is worker-only, so discover.* stays off it.
		await registered.get("code")!({
			code: "async () => await discover.list_namespaces({})",
		});
		expect(executedPrograms).toHaveLength(0);
		expect(response.structuredContent.result).toEqual(
			legacy.structuredContent.result,
		);
		expect(legacy.structuredContent).not.toHaveProperty("completionEvidence");
		executeToolMock.mockResolvedValue({
			content: [],
			structuredContent: { value: "large ".repeat(10000) },
			_meta: {},
			isError: false,
		});
		const large = await registered.get("code")!({
			invocation: { callable: "test.soft_fail", args: {} },
		});
		expect(large.structuredContent.result.__tedix_truncated).toBe(true);
		const put = vi.fn().mockResolvedValue(undefined);
		Object.assign(ctx.env, { AGGREGATE_CACHE: { put, get: vi.fn() } });
		const retained = await registered.get("code")!({
			invocation: { callable: "test.soft_fail", args: {} },
		});
		expect(retained.structuredContent.result.__tedix_result_handle).toBe(true);
		expect(put).toHaveBeenCalledTimes(1);
		expect(put.mock.calls[0]?.[2].customMetadata.principal).toBe(
			"user:user-uuid",
		);
		expect(get).not.toHaveBeenCalled();
	});

	it("bounds a hung structured provider with the configured execution timeout", async () => {
		vi.useFakeTimers();
		const providers = await trackStructuredProviders();
		const entered = Promise.withResolvers<void>();
		const result =
			Promise.withResolvers<Awaited<ReturnType<typeof executeTool>>>();
		const invocations: Promise<unknown>[] = [];
		try {
			const registered = new Map<string, (args: unknown) => Promise<any>>();
			const read = tool({
				annotations: { readOnlyHint: true, destructiveHint: false },
				config: { transport: "rpc", endpoint: "test/read" },
			});
			const ctx = makeServerCtx(new Map([[read.toolId, read]]));
			ctx.appMetadata!.mcpConfig!.codeModeTimeout = 25;
			executeToolMock.mockImplementation(() => {
				entered.resolve();
				return result.promise;
			});
			await registerCodeModeTools(
				{
					registerTool: (name: string, _config: unknown, handler: any) =>
						registered.set(name, handler),
				} as never,
				ctx,
			);
			const pending = registered.get("code")!({
				invocation: { callable: "test.soft_fail", args: {} },
			});
			invocations.push(pending);
			await awaitProviderEntry(entered.promise, pending);
			expect(providers.pending).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(25);
			const response = await pending;
			expect(response.isError).toBe(true);
			expect(response.structuredContent.error).toContain(
				"timed out after 25ms",
			);
			expect(executeToolMock).toHaveBeenCalledTimes(1);
		} finally {
			result.resolve({
				content: [],
				structuredContent: null,
				_meta: {},
				isError: false,
			});
			await Promise.allSettled([...invocations, ...providers.pending]);
			providers.restore();
			vi.useRealTimers();
		}
	});

	it("does not attribute a late timed-out read to the next overlapping invocation", async () => {
		vi.useFakeTimers();
		const providers = await trackStructuredProviders();
		const firstEntered = Promise.withResolvers<void>();
		const secondEntered = Promise.withResolvers<void>();
		const firstResult =
			Promise.withResolvers<Awaited<ReturnType<typeof executeTool>>>();
		const secondResult =
			Promise.withResolvers<Awaited<ReturnType<typeof executeTool>>>();
		const invocations: Promise<unknown>[] = [];
		try {
			const registered = new Map<string, (args: unknown) => Promise<any>>();
			const read = tool({
				annotations: { readOnlyHint: true, destructiveHint: false },
				config: { transport: "rpc", endpoint: "test/read" },
			});
			const ctx = makeServerCtx(new Map([[read.toolId, read]]));
			ctx.appMetadata!.mcpConfig!.codeModeTimeout = 25;
			const result = (value: string) => ({
				content: [],
				structuredContent: { value },
				_meta: {
					"io.tedix/readCollection": {
						version: 1,
						kind: "connected_collection_read",
						source: {
							appId: "10000000-0000-4000-8000-000000000001",
							appSlug: "example",
							toolName: "read",
							connectionProviderId: "example",
						},
						collection: value,
						observedAt: "2026-11-01T00:00:00Z",
					},
				},
				isError: false,
			});
			executeToolMock
				.mockImplementationOnce(() => {
					firstEntered.resolve();
					return firstResult.promise;
				})
				.mockImplementationOnce(() => {
					secondEntered.resolve();
					return secondResult.promise;
				});
			await registerCodeModeTools(
				{
					registerTool: (name: string, _config: unknown, handler: any) =>
						registered.set(name, handler),
				} as never,
				ctx,
			);
			const first = registered.get("code")!({
				invocation: { callable: "test.soft_fail", args: { request: 1 } },
			});
			invocations.push(first);
			await awaitProviderEntry(firstEntered.promise, first);
			await vi.advanceTimersByTimeAsync(25);
			const timedOut = await first;
			expect(timedOut.isError).toBe(true);
			const second = registered.get("code")!({
				invocation: { callable: "test.soft_fail", args: { request: 2 } },
			});
			invocations.push(second);
			await awaitProviderEntry(secondEntered.promise, second);
			expect(providers.pending).toHaveLength(2);
			firstResult.resolve(result("first"));
			await providers.pending[0];
			secondResult.resolve(result("second"));
			const response = await second;
			expect(response.structuredContent.result).toMatchObject({
				value: "second",
			});
			expect(response._meta["io.tedix/readCollections"]).toEqual([
				{
					innerCallId: `${response.structuredContent.executionId}:0`,
					observation: result("second")._meta["io.tedix/readCollection"],
				},
			]);
			expect(response.structuredContent.executionId).not.toBe(
				timedOut.structuredContent.executionId,
			);
			expect(executeToolMock).toHaveBeenCalledTimes(2);
			const rpcIds = logSpy.mock.calls.flatMap(([message]: unknown[]) => {
				if (typeof message !== "string" || !message.startsWith('{"_cm":"rpc"'))
					return [];
				return [JSON.parse(message).executionId];
			});
			expect(rpcIds.sort()).toEqual(
				[
					timedOut.structuredContent.executionId,
					response.structuredContent.executionId,
				].sort(),
			);
			expect(executedPrograms).toHaveLength(0);
		} finally {
			const empty = {
				content: [],
				structuredContent: null,
				_meta: {},
				isError: false,
			};
			firstResult.resolve(empty);
			secondResult.resolve(empty);
			await Promise.allSettled([...invocations, ...providers.pending]);
			providers.restore();
			vi.useRealTimers();
		}
	});

	it.each<Partial<AppTool>>([
		{
			annotations: { readOnlyHint: false, destructiveHint: false },
			config: { transport: "rpc", endpoint: "test/read" },
		},
		{
			annotations: { readOnlyHint: true, destructiveHint: true },
			config: { transport: "rpc", endpoint: "test/read" },
		},
		{
			annotations: { readOnlyHint: true, destructiveHint: false },
			config: { transport: "code", code: "async () => 1" },
		},
	])(
		"keeps ineligible typed calls in the existing sandbox before dispatch",
		async (overrides) => {
			const registered = new Map<string, (args: unknown) => Promise<any>>();
			const configured = tool(overrides);
			const ctx = makeServerCtx(new Map([[configured.toolId, configured]]));
			await registerCodeModeTools(
				{
					registerTool: (name: string, _config: unknown, handler: any) =>
						registered.set(name, handler),
				} as never,
				ctx,
			);
			await registered.get("code")!({
				invocation: {
					callable: "test.soft_fail",
					args: JSON.parse('{"__proto__":{"safe":true},"text":"quote\\\""}'),
				},
			});
			expect(executedPrograms).toHaveLength(1);
			expect(executedPrograms[0]).toContain("JSON.parse(");
			expect(executeToolMock.mock.calls.length).toBeLessThanOrEqual(1);
		},
	);

	it.each([
		"test.toString",
		"test.constructor",
		"__proto__.read",
		"foreign.read",
	])(
		"rejects unavailable or inherited structured callable %s without dispatch",
		async (callable) => {
			const registered = new Map<string, (args: unknown) => Promise<any>>();
			await registerCodeModeTools(
				{
					registerTool: (name: string, _config: unknown, handler: any) =>
						registered.set(name, handler),
				} as never,
				makeServerCtx(),
			);
			const response = await registered.get("code")!({
				invocation: { callable, args: {} },
			});
			expect(response.isError).toBe(true);
			expect(executeToolMock).not.toHaveBeenCalled();
		},
	);

	it("does not dispatch a structured call denied by the current capability scope", async () => {
		const registered = new Map<string, (args: unknown) => Promise<any>>();
		const ctx = makeServerCtx();
		ctx.appMetadata!.mcpConfig!.toolScopes = { soft_fail: ["mcp:read"] };
		await registerCodeModeTools(
			{
				registerTool: (name: string, _config: unknown, handler: any) =>
					registered.set(name, handler),
			} as never,
			ctx,
		);
		const response = await registered.get("code")!({
			invocation: { callable: "test.soft_fail", args: {} },
		});
		expect(response.isError).toBe(true);
		expect(response.structuredContent.requiredScopes).toEqual(["mcp:read"]);
		expect(executeToolMock).not.toHaveBeenCalled();
	});

	it.each([true, false])(
		"forwards a Home receipt through the real Code Mode approval bridge (approved=%s)",
		async (approved) => {
			const create = tool({
				toolId: "tedix__create_os_output",
				annotations: { destructiveHint: true },
				config: {
					transport: "rpc",
					endpoint: "osWorkspaces/outputs/create",
					_aggregateNamespace: "os",
				},
			});
			const ctx = makeServerCtx(new Map([[create.toolId, create]]));
			const resolveHomeToolApproval = vi.fn().mockResolvedValue({ approved });
			Object.assign(ctx, {
				callerIdentity: {
					authType: "service",
					kernel: true,
					userId: "user-uuid",
					organizationId: "org-uuid",
				},
				apiClient: {
					audit: createGatewayLedgerApi(),
					mcpGovernance: { resolveHomeToolApproval },
				},
			});
			executeToolMock.mockResolvedValue({
				content: [],
				structuredContent: { output: { id: "new-sheet" } },
				_meta: {},
			});
			const registerTool = vi.fn();
			await registerCodeModeTools({ registerTool } as never, ctx);
			const handler = registerTool.mock.calls.find(
				([name]) => name === "code",
			)![2];
			const result = await handler(
				{ code: "async () => home_approved_sheet" },
				{
					mcpReq: {
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": {},
							"com.tedix/homeApprovalRequestId": "sample-approval",
						},
					},
				},
			);
			expect(resolveHomeToolApproval).toHaveBeenCalledWith({
				organizationId: "org-uuid",
				userId: "user-uuid",
				appSlug: "test-app",
				toolName: "os.create_os_output",
				args: { kind: "sheet", title: "Opportunities" },
				approvalRequestId: "sample-approval",
				credential: "user",
			});
			if (approved) {
				expect(executeToolMock).toHaveBeenCalledTimes(1);
				expect(executeToolMock.mock.calls[0]![3]).toMatchObject({
					homeApprovedCall: true,
				});
				expect(result.isError).not.toBe(true);
			} else {
				expect(executeToolMock).not.toHaveBeenCalled();
				expect(result.isError).toBe(true);
			}
		},
	);

	it.each(["2026-07-28", "2025-11-25"])(
		"confirms a Code Mode destructive tool on %s",
		async (version) => {
			const destructive = tool({ annotations: { destructiveHint: true } });
			const ctx = makeServerCtx(
				new Map([
					[destructive.toolId, destructive],
					[
						"test__allowed",
						tool({
							toolId: "test__allowed",
							annotations: { readOnlyHint: true },
						}),
					],
				]),
			);
			ctx.appMetadata!.mcpConfig!.toolScopes = {
				soft_fail: ["mcp:apps.write"],
				allowed: ["mcp:apps.write"],
			};
			Object.assign(ctx, {
				callerIdentity: {
					authType: "oauth",
					userId: "user-uuid",
					scopes: ["mcp:apps.admin", "mcp:apps.write"],
				},
			});
			const elicitInput = vi.fn(async () => ({
				action: "accept",
				content: { reason: "archive scratch" },
			}));
			Object.assign(ctx, { server: { server: { elicitInput } } });
			const registerTool = vi.fn();
			await registerCodeModeTools({ registerTool } as never, ctx);
			const handler = registerTool.mock.calls.find(
				([name]) => name === "code",
			)![2];
			const code = "async () => destructive_mrtr_caught_then_write";
			const meta = {
				"io.modelcontextprotocol/protocolVersion": version,
				"io.modelcontextprotocol/clientCapabilities": {
					elicitation: { form: {} },
					extensions: { "io.modelcontextprotocol/tasks": {} },
				},
			};
			const first = await handler({ code }, { mcpReq: { _meta: meta } });
			if (version === "2025-11-25") {
				// No round-trip channel on this version: the destructive tool is
				// denied, and only the read the program makes afterwards runs.
				expect(elicitInput).not.toHaveBeenCalled();
				expect(first._meta?.["tedix/inputRequired"]).toBeUndefined();
				expect(
					executeToolMock.mock.calls.map(([, called]) => called.toolId),
				).toEqual(["test__allowed"]);
				return;
			}
			expect(elicitInput).not.toHaveBeenCalled();
			expect(executeToolMock).not.toHaveBeenCalled();
			const marker = first._meta["tedix/inputRequired"];
			expect(marker.inputRequests.approval.method).toBe("elicitation/create");
			const retryMeta = {
				...meta,
				"tedix/inputResponses": {
					requestState: marker.requestState,
					inputResponses: {
						approval: {
							action: "accept",
							content: { reason: "archive scratch" },
						},
					},
				},
			};
			const changed = await handler(
				{ code: "async () => destructive_mrtr_changed_args" },
				{ mcpReq: { _meta: retryMeta } },
			);
			expect(JSON.stringify(changed)).toContain("request_mismatch");
			expect(executeToolMock).not.toHaveBeenCalled();
			await handler({ code }, { mcpReq: { _meta: retryMeta } });
			expect(executeToolMock).toHaveBeenCalledTimes(2);
			expect(elicitInput).not.toHaveBeenCalled();
		},
	);

	it("does not offer an MRTR replay after a Code Mode dispatch", async () => {
		const destructive = tool({ annotations: { destructiveHint: true } });
		const ctx = makeServerCtx(
			new Map([
				[destructive.toolId, destructive],
				[
					"test__allowed",
					tool({
						toolId: "test__allowed",
						annotations: { readOnlyHint: true },
					}),
				],
			]),
		);
		ctx.appMetadata!.mcpConfig!.toolScopes = {
			soft_fail: ["mcp:apps.write"],
			allowed: ["mcp:apps.write"],
		};
		Object.assign(ctx, {
			callerIdentity: {
				authType: "oauth",
				userId: "user-uuid",
				scopes: ["mcp:apps.admin", "mcp:apps.write"],
			},
		});
		const elicitInput = vi.fn();
		Object.assign(ctx, { server: { server: { elicitInput } } });
		const registerTool = vi.fn();
		await registerCodeModeTools({ registerTool } as never, ctx);
		const handler = registerTool.mock.calls.find(
			([name]) => name === "code",
		)![2];
		const result = await handler(
			{ code: "async () => destructive_mrtr_prior_dispatch" },
			{
				mcpReq: {
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientCapabilities": {
							elicitation: { form: {} },
						},
					},
				},
			},
		);
		expect(result._meta?.["tedix/inputRequired"]).toBeUndefined();
		expect(executeToolMock).toHaveBeenCalledTimes(1);
		expect(elicitInput).not.toHaveBeenCalled();
	});

	it.each(["scope_denial", "scope_denial_sdk_error", "scope_denial_caught"])(
		"challenges trusted denial before dispatch even when the SDK masks it: %s",
		async (code) => {
			const registered = new Map<string, (args: unknown) => Promise<any>>();
			const server = {
				registerTool: (name: string, _config: unknown, handler: any) =>
					registered.set(name, handler),
			};
			const ctx = makeServerCtx();
			ctx.appMetadata!.mcpConfig!.toolScopes = {
				soft_fail: ["mcp:apps.write"],
			};
			await registerCodeModeTools(server as never, ctx);
			const result = await registered.get("code")!({
				code: `async () => ${code}`,
			});
			expect(result.isError).toBe(true);
			expect(result._meta["mcp/www_authenticate"][0]).toContain(
				'scope="mcp:apps.write"',
			);
			expect(result.structuredContent.dispatchedCalls).toBe(0);
			expect(executeToolMock).not.toHaveBeenCalled();
		},
	);
	it.each([
		["public", [{ type: "noauth" }]],
		["authenticated", [{ type: "oauth2" }]],
		["hybrid", [{ type: "noauth" }, { type: "oauth2" }]],
	])(
		"registered code advertises %s auth independently of inner tool scopes",
		async (authMode, securitySchemes) => {
			const registerTool = vi.fn();
			const ctx = makeServerCtx();
			ctx.appMetadata!.mcpConfig!.authMode = authMode as
				| "public"
				| "authenticated"
				| "hybrid";
			ctx.appMetadata!.mcpConfig!.toolScopes = {
				soft_fail: ["mcp:apps.write"],
			};
			await registerCodeModeTools({ registerTool } as never, ctx);
			expect(
				registerTool.mock.calls.find(([name]) => name === "code")?.[1]
					.annotations,
			).toEqual({
				readOnlyHint: false,
				destructiveHint: true,
				openWorldHint: true,
			});
			expect(
				registerTool.mock.calls.find(([name]) => name === "code")?.[1]._meta,
			).toEqual({
				securitySchemes,
				"com.tedix/structuredCall": { version: 1 },
			});
		},
	);

	it("names the missing permission without a replay challenge after a potentially mutating builtin", async () => {
		const registered = new Map<string, (args: unknown) => Promise<any>>();
		const server = {
			registerTool: (name: string, _config: unknown, handler: any) =>
				registered.set(name, handler),
		};
		const ctx = makeServerCtx();
		ctx.appMetadata!.mcpConfig!.toolScopes = { soft_fail: ["mcp:apps.write"] };
		await registerCodeModeTools(server as never, ctx);
		const result = await registered.get("code")!({
			code: "async () => scope_denial_caught_prior_builtin",
		});
		expect(result.isError).toBe(true);
		expect(result._meta?.["mcp/www_authenticate"]).toBeUndefined();
		expect(result.structuredContent.missingScopes).toContain("mcp:apps.write");
		expect(result.content[0].text).toContain(
			'Allow the "mcp:apps.write" permission when reconnecting.',
		);
		expect(result.structuredContent.replayUnsafeBuiltinCalls).toBe(1);
	});

	it("does not trigger replay after an earlier dispatch or trust sandbox error text", async () => {
		const registered = new Map<string, (args: unknown) => Promise<any>>();
		const server = {
			registerTool: (name: string, _config: unknown, handler: any) =>
				registered.set(name, handler),
		};
		const ctx = makeServerCtx(
			new Map([
				["test__soft_fail", tool()],
				["test__allowed", tool({ toolId: "test__allowed" })],
			]),
		);
		ctx.appMetadata!.mcpConfig!.toolScopes = {
			soft_fail: ["mcp:apps.write"],
			allowed: [],
		};
		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: "ok" }],
			structuredContent: { ok: true },
			_meta: {},
			isError: false,
		});
		await registerCodeModeTools(server as never, ctx);
		const partial = await registered.get("code")!({
			code: "async () => scope_denial_caught_prior_dispatch",
		});
		expect(partial.isError).toBe(true);
		expect(partial._meta?.["mcp/www_authenticate"]).toBeUndefined();
		expect(partial.structuredContent.missingScopes).toContain("mcp:apps.write");
		expect(partial.structuredContent.dispatchedCalls).toBe(1);
		expect(executeToolMock).toHaveBeenCalledTimes(1);
		const spoof = await registered.get("code")!({
			code: "async () => spoofed_auth",
		});
		expect(spoof.isError).toBe(true);
		expect(spoof._meta?.["mcp/www_authenticate"]).toBeUndefined();
	});

	it("attests an inner workflow run when code returns only a summary", async () => {
		const runId = "55555555-5555-4555-8555-555555555555";
		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: JSON.stringify({ runId }) }],
			structuredContent: { runId },
			_meta: {},
			isError: false,
		});
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		const server = {
			registerTool: vi.fn(
				(
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => {
					registered.set(name, handler);
				},
			),
		};
		const workflowTool = tool({
			toolId: "cto__run_skill_workflow",
			title: "Run skill workflow",
		});
		const ctx = makeServerCtx(new Map([[workflowTool.toolId, workflowTool]]));
		ctx.callerIdentity!.scopes = ["mcp:skills.write"];
		await registerCodeModeTools(server as never, ctx);
		const response = (await registered.get("code")?.({
			code: "async () => workflow_run_receipt()",
		})) as {
			structuredContent?: {
				result?: unknown;
				resultIdentity?: Record<string, unknown>;
			};
		};
		expect(response.structuredContent?.result).toEqual({
			summary: "workflow queued",
		});
		expect(response.structuredContent?.resultIdentity).toMatchObject({
			skillWorkflowRuns: [runId],
		});
	});

	it("fails execution and telemetry for uncaught inner MCP errors", async () => {
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		const server = {
			registerTool: vi.fn(
				(
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => {
					registered.set(name, handler);
				},
			),
		};

		await registerCodeModeTools(server as never, makeServerCtx());
		const response = (await registered.get("code")?.({
			code: "async () => test.soft_fail({})",
		})) as {
			isError?: boolean;
			structuredContent?: {
				error?: string;
			};
		};

		const telemetry = logSpy.mock.calls.map(([message]: unknown[]) =>
			typeof message === "string" && message.startsWith('{"_cm"')
				? (JSON.parse(message) as Record<string, unknown>)
				: null,
		);
		const rpcLog = telemetry.find(
			(entry: Record<string, unknown> | null) => entry?._cm === "rpc",
		);
		const execLog = telemetry.find(
			(entry: Record<string, unknown> | null) => entry?._cm === "exec",
		);

		expect(rpcLog).toMatchObject({
			_cm: "rpc",
			appId: "app-uuid",
			appSlug: "test-app",
			orgId: "org-uuid",
			userId: "user-uuid",
			tediId: "tedi-uuid",
			authType: "tedi",
			traceId: "trace-uuid",
			ns: "test",
			tool: "soft_fail",
			success: false,
		});
		expect(rpcLog?.executionId).toEqual(expect.any(String));
		expect(execLog).toMatchObject({ _cm: "exec", success: false });
		// Every inner call failed: the run is an MCP error, not a quiet result.
		expect(response.isError).toBe(true);
		expect(response.structuredContent).toMatchObject({
			error: "soft fail",
		});
		const codeSpan = enteredSpans.find(
			(span) => span.name === "tedix.mcp.code_exec",
		);
		expect(codeSpan).toMatchObject({
			attributes: {
				"tedix.trace_id": "trace-uuid",
				"tedix.app_id": "app-uuid",
				"tedix.execution_id": expect.any(String),
			},
		});
		expect(JSON.stringify(codeSpan)).not.toContain("async () =>");
	});

	it("puts failures before the result and flags a partial run", async () => {
		const registered = new Map<string, (args: unknown) => Promise<any>>();
		const server = {
			registerTool: (name: string, _config: unknown, handler: any) =>
				registered.set(name, handler),
		};
		const ctx = makeServerCtx(
			new Map([
				["test__soft_fail", tool()],
				["test__allowed", tool({ toolId: "test__allowed" })],
			]),
		);
		ctx.appMetadata!.mcpConfig!.toolScopes = { soft_fail: [], allowed: [] };
		executeToolMock.mockResolvedValueOnce({
			content: [{ type: "text", text: "ok" }],
			structuredContent: { ok: true },
			_meta: {},
			isError: false,
		});
		await registerCodeModeTools(server as never, ctx);
		const response = await registered.get("code")!({
			code: "async () => mixed_inner_calls",
		});
		expect(response.isError).toBeUndefined();
		expect(response.structuredContent.partial).toBe(true);
		expect(response.structuredContent.failures).toEqual([
			{ tool: "test.soft_fail", error: expect.stringContaining("soft fail") },
		]);
		const keys = Object.keys(response.structuredContent);
		expect(keys.slice(0, 4)).toEqual([
			"executionId",
			"partial",
			"failures",
			"result",
		]);
		const text = response.content[0].text as string;
		expect(text.indexOf('"failures"')).toBeLessThan(text.indexOf('"result"'));
	});

	it("leaves an all-succeeded run unchanged", async () => {
		const registered = new Map<string, (args: unknown) => Promise<any>>();
		const server = {
			registerTool: (name: string, _config: unknown, handler: any) =>
				registered.set(name, handler),
		};
		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: "ok" }],
			structuredContent: { ok: true },
			_meta: {},
			isError: false,
		});
		await registerCodeModeTools(server as never, makeServerCtx());
		const response = await registered.get("code")!({
			code: "async () => test.soft_fail({})",
		});
		expect(response.isError).toBeUndefined();
		expect(response.structuredContent).not.toHaveProperty("partial");
		expect(response.structuredContent).not.toHaveProperty("failures");
		expect(Object.keys(response.structuredContent).slice(0, 2)).toEqual([
			"executionId",
			"result",
		]);
	});

	it("uses the shared tool-result normalizer for Code Mode values", async () => {
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		const server = {
			registerTool: vi.fn(
				(
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => {
					registered.set(name, handler);
				},
			),
		};
		executeToolMock.mockResolvedValue({
			content: [
				{ type: "text", text: '{"rows":' },
				{ type: "text", text: "[1,2]}" },
			],
			structuredContent: null,
			_meta: {},
			isError: false,
		});

		await registerCodeModeTools(server as never, makeServerCtx());
		const response = (await registered.get("code")?.({
			code: "async () => test.soft_fail({})",
		})) as { structuredContent?: { result?: unknown } };

		expect(response.structuredContent?.result).toMatchObject({ rows: [1, 2] });
	});

	it.each([
		["active", {}, 3],
		["provisioning", {}, 3],
		["active", { error: "explicit failure" }, 2],
		["active", { id: "invalid" }, 2],
		["active", { running: true }, 3],
	] as const)(
		"accounts repeated typed lookup %s %j honestly",
		async (status, flags, dispatches) => {
			const record = { ...tediRecord, status, ...flags };
			if (!("id" in flags))
				expect(TediSchema.safeParse(record).success).toBe(true);
			executeToolMock.mockResolvedValue({
				content: [{ type: "text", text: JSON.stringify(record) }],
				structuredContent: record,
				_meta: {},
				isError: false,
			});
			const getter = tool({
				toolId: "tedis__get_tedi",
				title: "Get fixture worker",
				annotations: { readOnlyHint: true },
				config: { endpoint: "tedis/get" },
			});
			const ctx = makeServerCtx(new Map([[getter.toolId, getter]]));
			ctx.callerIdentity!.scopes = ["mcp:tedis.read"];
			const registered = new Map<string, (args: unknown) => Promise<unknown>>();
			await registerCodeModeTools(
				{
					registerTool: (
						name: string,
						_config: unknown,
						handler: (args: unknown) => Promise<unknown>,
					) => registered.set(name, handler),
				} as never,
				ctx,
			);
			const response = (await registered.get("code")!({
				code: "async () => repeated_tedi_lookup()",
			})) as {
				structuredContent: {
					error?: string;
					result: Array<{
						id?: string;
						status?: string;
						completionEvidence?: unknown;
					}>;
				};
			};
			expect(executeToolMock).toHaveBeenCalledTimes(dispatches);
			if (dispatches === 2) {
				expect(response.structuredContent.error).toContain(
					"Identical call blocked",
				);
				return;
			}
			const rows = response.structuredContent.result;
			expect(rows).toHaveLength(3);
			expect(rows.map((row) => row.status)).toEqual(Array(3).fill(status));
			expect(rows.every((row) => row.completionEvidence === undefined)).toBe(
				true,
			);
			expect(response.structuredContent).not.toHaveProperty(
				"completionEvidence",
			);
		},
	);

	it("blocks the third identical failed call within one execution", async () => {
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		const server = {
			registerTool: vi.fn(
				(
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => {
					registered.set(name, handler);
				},
			),
		};

		const serverCtx = makeServerCtx();
		await registerCodeModeTools(server as never, serverCtx);
		const response = (await registered.get("code")?.({
			code: "async () => repeated_soft_fail()",
		})) as {
			structuredContent?: {
				result?: string[];
			};
		};

		expect(executeToolMock).toHaveBeenCalledTimes(2);
		expect(response.structuredContent?.result).toHaveLength(3);
		expect(response.structuredContent?.result).toEqual([
			"soft fail",
			"soft fail",
			expect.stringContaining("Identical call blocked"),
		]);
		// One change record per inner call: two that ran, one refused.
		const records = await (
			serverCtx.apiClient.audit as unknown as ReturnType<
				typeof createGatewayLedgerApi
			>
		).listChangeRecords({});
		expect(records).toMatchObject([
			{ outcome: "not_applied", decision: { verdict: "allow" } },
			{ outcome: "not_applied", decision: { verdict: "allow" } },
			{
				outcome: "denied",
				decision: { gate: "budget", reason: "identical_call_blocked" },
			},
		]);
		for (const record of records)
			expect(record).toMatchObject({
				resource: "tool:test__soft_fail",
				source: { surface: "mcp_codemode", traceId: "trace-uuid" },
				actor: { organizationId: "org-uuid" },
			});
	});

	it("blocks retries immediately after a non-retryable secret-egress denial", async () => {
		executeToolMock.mockResolvedValue({
			content: [
				{
					type: "text",
					text: "Tool call blocked: arguments matched the GitHub token pattern.",
				},
			],
			structuredContent: null,
			_meta: {
				"tedix/error": {
					code: "SECRET_EGRESS_DENIED",
					status: 403,
					retryable: false,
				},
			},
			isError: true,
		});
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		await registerCodeModeTools(
			{
				registerTool: (
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => registered.set(name, handler),
			} as never,
			makeServerCtx(),
		);
		const response = (await registered.get("code")?.({
			code: "async () => repeated_soft_fail()",
		})) as { structuredContent?: Record<string, unknown> };

		expect(executeToolMock).toHaveBeenCalledOnce();
		expect(response.structuredContent).toMatchObject({
			code: "SECRET_EGRESS_DENIED",
			status: 403,
			retryable: false,
		});
	});

	it("marks a failed program as credential-missing only when no inner call reached the provider", async () => {
		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: "Connection credential not found." }],
			structuredContent: null,
			_meta: { "tedix/credentialMissing": true },
			isError: true,
		});
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		await registerCodeModeTools(
			{
				registerTool: (
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => registered.set(name, handler),
			} as never,
			makeServerCtx(),
		);
		const run = async () =>
			(await registered.get("code")?.({
				code: "async () => await test.soft_fail({})",
			})) as { isError?: boolean; _meta?: Record<string, unknown> };

		const missing = await run();
		expect(missing.isError).toBe(true);
		expect(missing._meta?.["tedix/credentialMissing"]).toBe(true);

		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: "Customer is not connected" }],
			structuredContent: null,
			_meta: {},
			isError: true,
		});
		const providerError = await run();
		expect(providerError.isError).toBe(true);
		expect(providerError._meta?.["tedix/credentialMissing"]).toBeUndefined();
	});

	it("reports a preflight secret-egress denial without dispatching the tool", async () => {
		preflightSecretEgressMock.mockResolvedValue({
			decision: undefined,
			denial: {
				content: [
					{
						type: "text",
						text: "Tool call blocked before public egress: arguments matched the GitHub token pattern.",
					},
				],
				structuredContent: {
					code: "SECRET_EGRESS_DENIED",
					retryable: false,
				},
				_meta: {
					"tedix/error": {
						code: "SECRET_EGRESS_DENIED",
						status: 403,
						retryable: false,
					},
				},
				isError: true,
			},
		});
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		await registerCodeModeTools(
			{
				registerTool: (
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => registered.set(name, handler),
			} as never,
			makeServerCtx(),
		);

		const response = (await registered.get("code")?.({
			code: "async () => test.soft_fail({ marker: 'fake' })",
		})) as {
			structuredContent?: {
				error?: string;
				code?: string;
				status?: number;
				retryable?: boolean;
			};
			_meta?: Record<string, unknown>;
		};

		expect(response.structuredContent?.error).toContain(
			"blocked before public egress",
		);
		expect(response.structuredContent).toMatchObject({
			code: "SECRET_EGRESS_DENIED",
			status: 403,
			retryable: false,
		});
		expect(response._meta?.["tedix/error"]).toEqual({
			code: "SECRET_EGRESS_DENIED",
			status: 403,
			retryable: false,
		});
		expect(preflightSecretEgressMock).toHaveBeenCalledOnce();
		expect(executeToolMock).not.toHaveBeenCalled();
	});

	it("preserves a structured-read secret-egress denial without dispatching the tool", async () => {
		const marker = ["ghp", "0123456789abcdefghij0123"].join("_");
		preflightSecretEgressMock.mockResolvedValue({
			decision: undefined,
			denial: {
				content: [
					{
						type: "text",
						text: "Tool call blocked before public egress: arguments matched a safe fake marker.",
					},
				],
				structuredContent: {
					code: "SECRET_EGRESS_DENIED",
					retryable: false,
				},
				_meta: {
					"tedix/error": {
						code: "SECRET_EGRESS_DENIED",
						status: 403,
						retryable: false,
					},
				},
				isError: true,
			},
		});
		const read = tool({
			toolId: "test__soft_fail",
			config: { transport: "rpc", endpoint: "test/read" },
			annotations: { readOnlyHint: true, destructiveHint: false },
		});
		const ctx = makeServerCtx(new Map([[read.toolId, read]]));
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		await registerCodeModeTools(
			{
				registerTool: (
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => registered.set(name, handler),
			} as never,
			ctx,
		);

		const response = (await registered.get("code")?.({
			invocation: {
				callable: "test.soft_fail",
				args: { body: `safe fake marker ${marker}` },
			},
		})) as {
			structuredContent?: Record<string, unknown>;
			_meta?: Record<string, unknown>;
		};

		expect(response.structuredContent).toMatchObject({
			code: "SECRET_EGRESS_DENIED",
			status: 403,
			retryable: false,
		});
		expect(response._meta?.["tedix/error"]).toEqual({
			code: "SECRET_EGRESS_DENIED",
			status: 403,
			retryable: false,
		});
		expect(preflightSecretEgressMock).toHaveBeenCalledWith(
			ctx,
			read,
			{ body: `safe fake marker ${marker}` },
			undefined,
		);
		expect(executeToolMock).not.toHaveBeenCalled();
	});

	it.each(["throw", "reject", "logs"])(
		"keeps discovery and tool calls successful when telemetry sinks %s",
		async (failure) => {
			const fail = () => {
				if (failure === "reject")
					return Promise.reject(
						new Error("Analytics Engine write limit exceeded"),
					);
				throw new Error("Analytics Engine write limit exceeded");
			};
			const writeDataPoint = vi.fn(failure === "logs" ? () => undefined : fail);
			const ctx = makeServerCtx(undefined, writeDataPoint);
			ctx.env.ANALYTICS = {
				writeDataPoint,
			} as unknown as AnalyticsEngineDataset;
			const pending: Promise<unknown>[] = [];
			ctx.ctx.waitUntil = (p) => {
				pending.push(p);
			};
			if (failure === "logs")
				logSpy.mockImplementation((message: unknown) => {
					if (
						typeof message === "string" &&
						(message.includes('"_cm"') || message.includes('"source":"mcp"'))
					)
						fail();
				});
			const registered = new Map<string, (args: unknown) => Promise<unknown>>();
			const server = {
				registerTool: (
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => {
					registered.set(name, handler);
				},
			};
			await registerCodeModeTools(server as never, ctx);
			executeToolMock.mockResolvedValue({
				content: [{ type: "text", text: "ok" }],
				structuredContent: { ok: true },
				_meta: {},
				isError: false,
			});
			const response = (await registered.get("code")!({
				code: "async () => test.soft_fail({})",
			})) as { isError?: boolean; structuredContent: { result: unknown } };
			expect(response.isError, JSON.stringify(response)).not.toBe(true);
			expect(executeToolMock).toHaveBeenCalledTimes(1);
			const discovery = (await registered.get("code")!({
				code: "async () => discover_search_slice",
			})) as { isError?: boolean; structuredContent: { result: unknown } };
			expect(discovery.isError).not.toBe(true);
			expect(discovery.structuredContent.result).toMatchObject({
				ok: true,
				firstCallable: "test.soft_fail",
				resultsIsArray: true,
			});
			await Promise.all(pending);
			expect(writeDataPoint).toHaveBeenCalled();
		},
	);

	it("writes rpc and exec telemetry directly to Analytics Engine", async () => {
		const writeDataPoint = vi.fn();
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		const server = {
			registerTool: vi.fn(
				(
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => {
					registered.set(name, handler);
				},
			),
		};

		const ctx = makeServerCtx(undefined, writeDataPoint);
		ctx.callerIdentity!.externalAgentSessionId = "session-1";
		Object.assign(ctx, { codeModeCatalogComplete: true });
		await registerCodeModeTools(server as never, ctx);
		await registered.get("code")?.({ code: "async () => test.soft_fail({})" });

		expect(writeDataPoint).toHaveBeenCalledTimes(2);
		const [rpc, exec] = writeDataPoint.mock.calls.map(([point]) => point);
		expect(rpc.blobs.slice(0, 5)).toEqual([
			"rpc",
			"app-uuid",
			"test-app",
			"org-uuid",
			"test.soft_fail",
		]);
		expect(rpc.indexes).toEqual(["app-uuid"]);
		expect(rpc.doubles[0]).toBe(0);
		// The per-session token report joins rpc and exec rows on this key and
		// sums innerResultChars (double11) as the no-Code-Mode baseline.
		expect(rpc.blobs[6]).toBe("agent:session-1");
		expect(exec.blobs[6]).toBe("agent:session-1");
		expect(rpc.doubles[10]).toBe("soft fail".length);
		expect(exec.blobs.slice(0, 5)).toEqual([
			"exec",
			"app-uuid",
			"test-app",
			"org-uuid",
			"code",
		]);
		expect(exec.indexes).toEqual(["app-uuid"]);
		expect(exec.doubles[0]).toBe(0);
		expect(exec.doubles[2]).toBe("async () => test.soft_fail({})".length);
		expect(exec.doubles[3]).toBe(1);
		expect(exec.doubles[4]).toBe(1);
		const source = ctx.loadedTools.get("test__soft_fail")!;
		expect(exec.doubles[13]).toBe(
			source.toolId.length +
				(source.description?.length ?? 0) +
				JSON.stringify(source.inputSchema).length,
		);
		expect(exec.doubles[14]).toBe(1);
		expect(exec.doubles[16]).toBe(1);
	});

	it("counts compact source schemas, excludes denied tools, and refuses unknown or partial baselines", () => {
		const compact = tool({
			inputSchema: { type: "object", properties: {} },
			inputSchemaChars: 1_600_000,
			config: {
				transport: "rpc",
				endpoint: "test/softFail",
				_discoveryShard: true,
			},
		});
		const denied = tool({ toolId: "test__denied" });
		const unmapped = tool({
			toolId: "test__list_mcp_authorizations",
			config: { transport: "rpc", endpoint: "test/notAuthorizationInventory" },
		});
		const ctx = makeServerCtx(
			new Map([
				[compact.toolId, compact],
				[denied.toolId, denied],
				[unmapped.toolId, unmapped],
			]),
		);
		Object.assign(ctx, { codeModeCatalogComplete: true });
		ctx.appMetadata!.mcpConfig!.toolScopes = {
			soft_fail: [],
			denied: ["mcp:apps.write"],
		};
		const measured = codeModeCatalogSize(ctx, undefined, new Set());
		expect(measured).toEqual({
			catalogChars:
				compact.toolId.length + (compact.description?.length ?? 0) + 1_600_000,
			catalogToolCount: 1,
			catalogComplete: true,
		});
		Object.assign(ctx, { codeModeCatalogComplete: false });
		expect(codeModeCatalogSize(ctx, undefined, new Set()).catalogComplete).toBe(
			false,
		);
		Object.assign(ctx, { codeModeCatalogComplete: true });
		delete compact.inputSchemaChars;
		expect(codeModeCatalogSize(ctx, undefined, new Set())).toEqual({
			catalogChars: 0,
			catalogToolCount: 0,
			catalogComplete: false,
		});
		compact.inputSchemaChars = 1_600_000;
		Object.defineProperty(ctx.appMetadata!.mcpConfig!, "toolScopes", {
			get() {
				throw new Error("Authorization inventory unavailable");
			},
		});
		expect(codeModeCatalogSize(ctx, undefined, new Set()).catalogComplete).toBe(
			false,
		);
	});

	it("bounds oversized successful code results before returning them to the model", async () => {
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		const server = {
			registerTool: vi.fn(
				(
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => {
					registered.set(name, handler);
				},
			),
		};

		await registerCodeModeTools(server as never, makeServerCtx());
		const response = (await registered.get("code")?.({
			code: "async () => large_result()",
		})) as {
			content: Array<{ text: string }>;
			structuredContent: {
				result: unknown;
				resultIdentity?: Record<string, unknown>;
			};
		};

		// The oversized result is bounded via the detectable `__tedix_truncated`
		// envelope — never the old bare clipped string that downstream parsers
		// silently treated as an empty result.
		expect(response.content[0]?.text).toContain("__tedix_truncated");
		const truncatedResult = response.structuredContent.result as Record<
			string,
			unknown
		>;
		expect(typeof truncatedResult).not.toBe("string");
		expect(truncatedResult.__tedix_truncated).toBe(true);
		expect(truncatedResult.marker).toBe("--- TRUNCATED ---");
		expect(typeof truncatedResult.preview).toBe("string");
		expect(truncatedResult.guidance).toContain("Narrow the projection");
		expect(response.structuredContent.resultIdentity).toEqual({
			status: {
				id: "workflow-run-1",
				status: "completed",
				tediId: "tedi-cto",
			},
			inspection: {
				revision: { revision: 8, skillSlug: "kernel-goal-loop" },
			},
		});
	});

	it("exposes the direct gateway runtime context inside the sandbox", async () => {
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		const server = {
			registerTool: vi.fn(
				(
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => {
					registered.set(name, handler);
				},
			),
		};

		await registerCodeModeTools(server as never, makeServerCtx());
		const response = (await registered.get("code")?.({
			code: "async () => codemode.__runtime()",
		})) as {
			structuredContent: {
				executionId: string;
				result: {
					appId: string;
					appSlug: string;
					executionId: string;
					mode: string;
					namespaceCount: number;
					surface: string;
					toolCount: number;
					executionSurface: {
						kind: string;
						participantIds: string[];
						sessionIds: string[];
						surfaceId: string;
					};
				};
			};
		};

		expect(response.structuredContent.result).toMatchObject({
			appId: "app-uuid",
			appSlug: "test-app",
			executionId: response.structuredContent.executionId,
			mode: "stateless",
			surface: "mcp-gateway",
			// 1 app tool + 5 ui + 1 codemode + 8 flow built-ins.
			toolCount: 15,
			namespaceCount: 4,
			executionSurface: {
				kind: "mcp-gateway",
				surfaceId: "mcp-gateway:app-uuid",
				participantIds: ["tedi-uuid", "user-uuid"],
				sessionIds: [response.structuredContent.executionId],
			},
		});
	});

	it("keeps discover.search results and meta intact across the worker clone boundary", async () => {
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		const server = {
			registerTool: vi.fn(
				(
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => {
					registered.set(name, handler);
				},
			),
		};

		await registerCodeModeTools(server as never, makeServerCtx());
		const response = (await registered.get("code")?.({
			code: "async () => discover_search_slice",
		})) as {
			structuredContent: {
				result: {
					firstCallable?: string;
					ok: boolean;
					resultsIsArray: boolean;
				};
			};
		};

		expect(response.structuredContent.result).toEqual({
			ok: true,
			firstCallable: "test.soft_fail",
			resultsIsArray: true,
			metaSurvivesClone: true,
		});
	});

	it("serializes side-effectful Computer calls inside one Code Mode execution", async () => {
		const registered = new Map<string, (args: unknown) => Promise<unknown>>();
		const server = {
			registerTool: vi.fn(
				(
					name: string,
					_config: unknown,
					handler: (args: unknown) => Promise<unknown>,
				) => {
					registered.set(name, handler);
				},
			),
		};
		const loadedTools = new Map([
			[
				"cto__exec",
				tool({
					toolId: "cto__exec",
					title: "Start Process",
					description: "Execute a Computer command",
				}),
			],
			[
				"cto__read_execution",
				tool({
					toolId: "cto__read_execution",
					title: "Read Process",
					description: "Read a workstation process",
				}),
			],
		]);
		const calls: string[] = [];
		executeToolMock.mockImplementation(async (_serverCtx, appTool) => {
			calls.push(`start:${appTool.toolId}`);
			await new Promise((resolve) => setTimeout(resolve, 10));
			calls.push(`end:${appTool.toolId}`);
			return {
				content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
				structuredContent: { ok: true, toolId: appTool.toolId },
				_meta: {},
				isError: false,
			};
		});
		const serverCtx = makeServerCtx(loadedTools);
		(serverCtx.appMetadata!.mcpConfig as Record<string, unknown>).toolScopes = {
			read_execution: [],
			exec: [],
		};

		await registerCodeModeTools(server as never, serverCtx);
		const result = await registered.get("code")?.({
			code: "async () => parallel_computer_side_effects",
		});
		expect(result).toMatchObject({
			structuredContent: {
				completionEvidence: {
					status: "succeeded",
					supportedClaims: [expect.stringContaining("cto.exec=succeeded")],
				},
				result: [
					expect.objectContaining({
						completionEvidence: expect.objectContaining({
							status: "succeeded",
						}),
					}),
					expect.anything(),
				],
			},
		});

		expect(calls).toEqual([
			"start:cto__exec",
			"end:cto__exec",
			"start:cto__read_execution",
			"end:cto__read_execution",
		]);
	});
});

describe("Code Mode native executor budget", () => {
	it.each([undefined, 90000])(
		"uses the default or explicit pin %s",
		async (pin) => {
			executorBudgets.length = 0;
			const registered = new Map<string, (args: unknown) => Promise<any>>();
			const server = {
				registerTool: (name: string, _config: unknown, handler: any) =>
					registered.set(name, handler),
			};
			const ctx = makeServerCtx();
			if (pin !== undefined) ctx.appMetadata!.mcpConfig!.codeModeTimeout = pin;
			await registerCodeModeTools(server as never, ctx);
			await registered.get("code")!({ code: "async () => 1" });
			expect(executorBudgets).toEqual([pin ?? 330000]);
		},
	);
});

// These cases traverse production constructor wiring; the special mock branch
// delegates execution to the real pinned SDK and an owned fake native Loader.
describe("production loader host wiring", () => {
	afterEach(() => vi.restoreAllMocks());
	const fixtureLoader = () => {
		const load = vi.fn(
			() =>
				({
					getEntrypoint: () => ({
						evaluate: async () => ({ result: 1, logs: [] }),
					}),
				}) as unknown as WorkerStub,
		);
		return { load, get: vi.fn() } as WorkerLoader & {
			load: ReturnType<typeof vi.fn>;
		};
	};
	const loaderEvents = (spy: ReturnType<typeof vi.spyOn>) =>
		spy.mock.calls.flatMap(([s]: unknown[]) => {
			if (
				typeof s !== "string" ||
				!s.startsWith('{"event":"tedix.dynamic_worker.loader_call"')
			)
				return [];
			return [JSON.parse(s)];
		});
	const assertPair = (
		spy: ReturnType<typeof vi.spyOn>,
		surface: string,
		reason: string,
	) => {
		expect(loaderEvents(spy)).toEqual(
			["attempted", "returned"].map((phase) => ({
				event: "tedix.dynamic_worker.loader_call",
				version: 1,
				surface,
				reason,
				method: "load",
				identity: "anonymous",
				phase,
			})),
		);
	};
	it("gateway production constructor uses actual decorated SDK load", async () => {
		const spy = vi.spyOn(console, "log").mockImplementation(() => {});
		const loader = fixtureLoader();
		const ctx = makeServerCtx();
		ctx.env.LOADER = loader;
		const callbacks = new Map<string, (args: unknown) => Promise<unknown>>();
		await registerCodeModeTools(
			{
				registerTool: (
					n: string,
					_c: unknown,
					h: (args: unknown) => Promise<unknown>,
				) => callbacks.set(n, h),
			} as never,
			ctx,
		);
		await callbacks.get("code")!({ code: "async () => native_loader_fixture" });
		expect(loader.load).toHaveBeenCalledTimes(1);
		assertPair(spy, "gateway_model_code", "gateway_model_authored_invocation");
	});
	it("stored transport constructor uses actual decorated SDK load", async () => {
		const spy = vi.spyOn(console, "log").mockImplementation(() => {});
		const loader = fixtureLoader();
		const ctx = makeServerCtx();
		ctx.env.LOADER = loader;
		const config = {
			transport: "code" as const,
			endpoint: "fixture/run",
			codeModule: "() => 'native_loader_fixture'",
		};
		const result = await new ToolHandler().execute({}, {
			...ctx,
			app: { slug: "fixture", organizationId: "fictional-org" },
			env: ctx.env,
			config,
			toolId: "run_fixture",
			executionId: "fictional",
			requestId: "fictional",
		} as unknown as ToolExecutionContext<typeof config>);
		expect(result.status).toBe(200);
		expect(loader.load).toHaveBeenCalledTimes(1);
		assertPair(spy, "stored_tool_code", "stored_tool_authored_invocation");
	});
	it("stateless tedi registration constructor uses actual decorated SDK load", async () => {
		const spy = vi.spyOn(console, "log").mockImplementation(() => {});
		const loader = fixtureLoader();
		const inner = new McpServer({ name: "fictional", version: "1" });
		inner.registerTool(
			"get_fixture",
			{ inputSchema: z.object({}) },
			async () => ({ content: [{ type: "text", text: "1" }] }),
		);
		const callbacks = new Map<string, (args: unknown) => Promise<unknown>>();
		expect(
			await registerStateless(
				{
					registerTool: (
						n: string,
						_c: unknown,
						h: (args: unknown) => Promise<unknown>,
					) => callbacks.set(n, h),
				} as never,
				inner,
				{ loader, tediId: "fictional" },
			),
		).toBe(true);
		await callbacks.get("code")!({ code: "async () => native_loader_fixture" });
		await inner.close();
		expect(loader.load).toHaveBeenCalledTimes(1);
		assertPair(
			spy,
			"tedi_stateless_mcp_code",
			"tedi_stateless_authored_invocation",
		);
	});
	it("durable tedi constructor passes its decorated loader to runtime", async () => {
		const spy = vi.spyOn(console, "log").mockImplementation(() => {});
		const loader = fixtureLoader();
		// Runtime-only import keeps this Node fixture out of the MCP source type
		// graph. Runtime source is checked separately in its owning workspace.
		const { createTediDurableCodemode } = await vi.importActual<{
			createTediDurableCodemode: (
				input: Record<string, unknown>,
			) => Promise<{ execute: (input: { code: string }) => Promise<unknown> }>;
		}>("../../../tedi-runtime/src/durable-codemode");
		const runtime = await createTediDurableCodemode({
			ctx: {} as DurableObjectState,
			env: {} as Cloudflare.Env,
			loader,
			name: "fictional",
			mcpRuntime: {} as never,
			workspace: {} as never,
		});
		await runtime.execute({ code: "async () => native_loader_fixture" });
		expect(loader.load).toHaveBeenCalledTimes(1);
		assertPair(spy, "tedi_durable_code", "tedi_durable_authored_invocation");
	});
	it("configured native catalog handler and owning callback make no loader calls or events", async () => {
		const spy = vi.spyOn(console, "log").mockImplementation(() => {});
		const loader = fixtureLoader();
		const ctx = makeServerCtx();
		ctx.env.LOADER = loader;
		const config = {
			transport: "catalog" as const,
			endpoint: "catalog/search" as const,
		};
		const result = await new ToolHandler().execute({ query: "soft" }, {
			...ctx,
			config,
			toolId: "search_catalog",
			catalogTransport: (
				...args: Parameters<
					import("@tedix/api-contract/schemas/tools").CatalogueTransportCallback
				>
			) => executeCatalogOperation(ctx, ...args),
		} as unknown as ToolExecutionContext<typeof config>);
		expect(result.status).toBe(200);
		expect(result.data).toHaveProperty("results");
		expect(loader.load).not.toHaveBeenCalled();
		expect(loader.get).not.toHaveBeenCalled();
		expect(loaderEvents(spy)).toEqual([]);
	});
});

describe("Connect outer payment rejection", () => {
	it("cannot dispatch a paid inner tool without a proof", async () => {
		const paid = tool({
			config: {
				endpoint: "test/softFail",
				payment: {
					enabled: true,
					amount: "0.01",
					network: "base",
					recipient: "recipient",
				},
			},
		});
		const ctx = {
			...makeServerCtx(new Map([[paid.toolId, paid]])),
			appSlug: "tenant-unified",
			connectionAppSlug: "connect",
		};
		const registered = new Map<string, (...args: any[]) => Promise<any>>();
		await registerCodeModeTools(
			{
				registerTool: (name: string, _config: unknown, handler: any) =>
					registered.set(name, handler),
			} as never,
			ctx,
		);
		await registered.get("code")!({ code: "async () => test.soft_fail({})" });
		expect(executeTool).not.toHaveBeenCalled();
	});
	it.each(["argument", "metadata"])(
		"rejects a %s proof before starting a sandbox",
		async (kind) => {
			const registered = new Map<string, (...args: any[]) => Promise<any>>();
			const ctx = {
				...makeServerCtx(),
				appSlug: "tenant-unified",
				connectionAppSlug: "connect",
			};
			await registerCodeModeTools(
				{
					registerTool: (name: string, _config: unknown, handler: any) =>
						registered.set(name, handler),
				} as never,
				ctx,
			);
			const result = await registered.get("code")!(
				{
					code: "async () => __runtime",
					...(kind === "argument" ? { payment: "proof" } : {}),
				},
				kind === "metadata"
					? { mcpReq: { _meta: { "x402/payment": "proof" } } }
					: undefined,
			);
			expect(result.isError).toBe(true);
			expect(result.content[0].text).toContain(
				"unavailable through this connection",
			);
			expect(executeTool).not.toHaveBeenCalled();
		},
	);
});
