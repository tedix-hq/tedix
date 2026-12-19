import { createGatewayLedgerApi } from "../../test/gateway-ledger";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { enteredSpans } from "../../test/stubs/cloudflare-workers";

const executedPrograms = vi.hoisted(() => [] as string[]);
vi.mock("@cloudflare/codemode", async () => {
	const actual = await vi.importActual<typeof import("@cloudflare/codemode")>(
		"@cloudflare/codemode",
	);
	return {
		...actual,
		DynamicWorkerExecutor: class DynamicWorkerExecutor {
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
							value: "x".repeat(100_000),
						},
						logs: [],
					};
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
					const result = await Promise.all(
						Array.from({ length: 4 }, () =>
							tool({ value: "same" }).catch((error: Error) => error.message),
						),
					);
					return { result, logs: [] };
				}
				if (code.includes("large_structured_reads")) {
					const read = providers.find((entry) => entry.name === "test")!.fns
						.read_page!;
					let calls = 0;
					try {
						for (; calls < 40; calls++) await read({ page: calls });
					} catch (error) {
						return {
							result: { calls, error: (error as Error).message },
							logs: [],
						};
					}
					return { result: { calls }, logs: [] };
				}
				const provider = providers.find((entry) => entry.name === "test");
				const tool = provider?.fns.soft_fail;
				if (!tool) throw new Error("test.soft_fail missing");
				const result = await tool({});
				return { result, logs: [] };
			}
		},
	};
});

vi.mock("./tool-execution", () => ({
	executeTool: vi.fn(),
}));

vi.mock("./tool-execution-preflight", () => ({
	preflightSecretEgress: vi.fn(),
}));

import { registerCodeModeTools } from "./codemode";
import { CODEMODE_INNER_PAYLOAD_BUDGET_CHARS } from "./codemode-execution";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";
import type { AppTool, ServerContext } from "./server-context";
import { executeTool } from "./tool-execution";
import { preflightSecretEgress } from "./tool-execution-preflight";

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
			TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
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
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					organizationId: "org-uuid",
				}),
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

	it("stops queued identical writes after the first non-retryable conflict", async () => {
		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: "CONFLICT: STALE_ATTEMPT" }],
			structuredContent: null,
			_meta: {
				"tedix/error": { code: "CONFLICT", status: 409, retryable: false },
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
		await registered.get("code")!({
			code: "async () => test.soft_fail({}) /* repeated_soft_fail */",
		});
		expect(executeToolMock).toHaveBeenCalledTimes(1);
	});

	it("stops a program before its structured results exceed the payload budget", async () => {
		const page = { rows: "x".repeat(500_000) };
		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: "page preview" }],
			structuredContent: page,
			_meta: {},
		});
		const readPage = tool({
			toolId: "test__read_page",
			annotations: { readOnlyHint: true },
		});
		const ctx = makeServerCtx(new Map([[readPage.toolId, readPage]]));
		ctx.appMetadata!.mcpConfig!.toolScopes = { read_page: [] };
		const registered = new Map<string, (args: unknown) => Promise<any>>();
		await registerCodeModeTools(
			{
				registerTool: (name: string, _config: unknown, handler: any) =>
					registered.set(name, handler),
			} as never,
			ctx,
		);
		const response = await registered.get("code")!({
			code: "async () => test.read_page({}) /* large_structured_reads */",
		});
		const calls = Math.ceil(
			CODEMODE_INNER_PAYLOAD_BUDGET_CHARS / JSON.stringify(page).length,
		);
		expect(executeToolMock).toHaveBeenCalledTimes(calls);
		expect(JSON.stringify(response.structuredContent)).toContain(
			"Code Mode execution budget exceeded",
		);
	});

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
		expect(response.structuredContent).toMatchObject({
			error: "insufficient_scope",
			message: expect.stringContaining("soft_fail"),
			required_scopes: ["mcp:read"],
			missing_scopes: ["mcp:read"],
			hint: 'Allow the "mcp:read" permission when reconnecting.',
		});
		expect(executeToolMock).not.toHaveBeenCalled();
	});

	it("runs only discovery and billing recovery while credits are used up", async () => {
		executeToolMock.mockResolvedValue({
			content: [],
			structuredContent: { ok: true },
			_meta: {},
			isError: false,
		});
		const walletRoutes: string[] = [];
		const reset = tool({
			toolId: "billing__reset_credit_usage",
			config: { transport: "rpc", endpoint: "billing/resetCreditUsage" },
			annotations: { readOnlyHint: false, destructiveHint: false },
		});
		const useReset = tool({
			toolId: "billing__use_usage_reset",
			config: { transport: "rpc", endpoint: "billing/useUsageReset" },
			annotations: { readOnlyHint: false, destructiveHint: false },
		});
		const grantReset = tool({
			toolId: "billing__grant_usage_reset",
			config: { transport: "rpc", endpoint: "billing/grantUsageReset" },
			annotations: { readOnlyHint: false, destructiveHint: false },
		});
		const recovery = (
			[
				["get_billing_overview", "billing/getOverview"],
				["create_top_up_checkout", "billing/createTopUpCheckout"],
				["set_pay_as_you_go", "billing/setPayAsYouGo"],
			] as const
		).map(([name, endpoint]) =>
			tool({
				toolId: `billing__${name}`,
				config: { transport: "rpc", endpoint },
				annotations: { readOnlyHint: false, destructiveHint: false },
			}),
		);
		const listResets = tool({
			toolId: "tedix__list_usage_resets",
			config: {
				transport: "rpc",
				endpoint: "billing/listUsageResets",
				_sourceAppSlug: "tedix",
			},
			annotations: { readOnlyHint: true, destructiveHint: false },
		});
		const ctx = makeServerCtx(
			new Map([
				["test__soft_fail", tool()],
				[reset.toolId, reset],
				[useReset.toolId, useReset],
				[grantReset.toolId, grantReset],
				...recovery.map((row) => [row.toolId, row] as const),
				[listResets.toolId, listResets],
			]),
		);
		ctx.appMetadata!.mcpConfig!.toolScopes = {
			soft_fail: [],
			reset_credit_usage: [],
			use_usage_reset: [],
			grant_usage_reset: [],
			get_billing_overview: [],
			create_top_up_checkout: [],
			set_pay_as_you_go: [],
			list_usage_resets: [],
		};
		Object.assign(ctx, {
			callerIdentity: {
				userId: "user-uuid",
				authType: "user",
				scopes: ["mcp:settings.admin", "platform:admin"],
			},
		});
		Object.assign(ctx.env, {
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			MCP_SUBSCRIPTIONS: {
				getByName: () => ({
					fetch: async (url: string) => {
						walletRoutes.push(url.split("/").pop()!);
						return Response.json({
							allowed: false,
							code: "monthly_credit_limit_reached",
						});
					},
				}),
			},
		});
		const registered = new Map<string, (args: unknown) => Promise<any>>();
		await registerCodeModeTools(
			{
				registerTool: (name: string, _config: unknown, handler: any) =>
					registered.set(name, handler),
			} as never,
			ctx,
		);
		const call = registered.get("code")!;

		// The same platform callables and arguments work here and on Connect.
		const platformCalls = [
			{ callable: "tedix.list_usage_resets", args: {} },
			{ callable: "billing.list_usage_resets", args: {} },
		];
		for (const invocation of [
			{ callable: "billing.use_usage_reset", args: {} },
			{
				callable: "platform.grant_usage_reset",
				args: { expiresAt: "2027-01-31T00:00:00.000Z" },
			},
			{ callable: "billing.get_billing_overview", args: {} },
			{
				callable: "billing.create_top_up_checkout",
				args: { packKey: "credits-1000" },
			},
			...platformCalls,
		]) {
			const allowed = await call({ invocation });
			expect(allowed.isError).not.toBe(true);
		}
		// Pay-as-you-go spends money, so it still asks for approval.
		const payg = await call({
			invocation: {
				callable: "billing.set_pay_as_you_go",
				args: { enabled: true, monthlyCapMicros: 1 },
			},
		});
		expect(JSON.stringify(payg)).not.toContain("monthly_credit_limit_reached");
		for (const code of [
			'async () => discover.search("billing")',
			"async () => codemode.__runtime()",
		]) {
			const allowed = await call({ code });
			expect(allowed.isError, JSON.stringify(allowed)).not.toBe(true);
		}
		expect(executeToolMock).toHaveBeenCalledTimes(6);
		expect(walletRoutes).toEqual([]);

		for (const input of [
			{ code: "async () => test.soft_fail({})" },
			{ invocation: { callable: "test.soft_fail", args: {} } },
			{
				invocation: {
					callable: "billing.reset_credit_usage",
					args: { subjectKind: "tedi", subjectKey: "tedi-uuid" },
				},
			},
		]) {
			const refused = await call(input);
			expect(refused.isError).toBe(true);
			expect(JSON.stringify(refused)).toContain("monthly_credit_limit_reached");
			expect(JSON.stringify(refused)).toContain(
				"billing.create_top_up_checkout",
			);
		}
		expect(executeToolMock).toHaveBeenCalledTimes(6);
		expect(walletRoutes).toEqual(["charge", "charge", "charge"]);

		// On Connect, `tedix.*` and `billing.*` run the selected organization's
		// mount; a staff tool is `platform.*` only.
		const mounted = (name: string, endpoint: string, readOnlyHint = false) =>
			tool({
				toolId: `acme_unified_tedix__${name}`,
				config: {
					transport: "rpc",
					endpoint,
					_aggregateNamespace: "acme_unified_tedix",
					_multiOrgOrganizationId: "org-acme",
				},
				annotations: { readOnlyHint, destructiveHint: false },
			});
		const connectTools = [
			mounted("list_usage_resets", "billing/listUsageResets", true),
			mounted("grant_usage_reset", "billing/grantUsageReset"),
			mounted("use_usage_reset", "billing/useUsageReset"),
			mounted("soft_fail", "test/softFail"),
		];
		const acme = {
			organizationId: "org-acme",
			descopeTenantId: "tenant-acme",
			gatewaySlug: "acme-unified",
		};
		Object.assign(ctx, {
			appSlug: "connect",
			loadedTools: new Map(connectTools.map((row) => [row.toolId, row])),
			callerIdentity: {
				userId: "user-uuid",
				authType: "oauth",
				scopes: ["mcp:settings.admin", "platform:admin"],
				verifiedMultiOrgOrganizations: [acme],
				connectDefaultOrganization: acme,
			},
		});
		Object.assign(ctx.env, {
			API_SERVICE: { fetch: async () => Response.json({}) },
		});
		ctx.appMetadata!.mcpConfig!.multiOrgConsent = true;
		ctx.appMetadata!.mcpConfig!.toolScopes = {
			soft_fail: [],
			list_usage_resets: [],
			use_usage_reset: [],
			grant_usage_reset: [],
		};
		registered.clear();
		await registerCodeModeTools(
			{
				registerTool: (name: string, _config: unknown, handler: any) =>
					registered.set(name, handler),
			} as never,
			ctx,
		);
		const connectCall = registered.get("code")!;
		for (const invocation of [
			...platformCalls,
			{
				callable: "platform.grant_usage_reset",
				args: { expiresAt: "2027-01-31T00:00:00.000Z" },
			},
			{ callable: "billing.use_usage_reset", args: {} },
		]) {
			const allowed = await connectCall({ invocation });
			expect(allowed.isError).not.toBe(true);
		}
		const staffAlias = await connectCall({
			invocation: {
				callable: "tedix.grant_usage_reset",
				args: { expiresAt: "2027-01-31T00:00:00.000Z" },
			},
		});
		expect(staffAlias.isError).toBe(true);
		expect(executeToolMock).toHaveBeenCalledTimes(10);
		expect(executeToolMock.mock.lastCall).toContainEqual(
			expect.objectContaining({
				toolId: "acme_unified_tedix__use_usage_reset",
			}),
		);
		expect(walletRoutes).toHaveLength(3);
		const refused = await connectCall({
			invocation: { callable: "tedix.soft_fail", args: {} },
		});
		expect(JSON.stringify(refused)).toContain("monthly_credit_limit_reached");
		expect(walletRoutes).toHaveLength(4);
		expect(executeToolMock).toHaveBeenCalledTimes(10);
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
});
