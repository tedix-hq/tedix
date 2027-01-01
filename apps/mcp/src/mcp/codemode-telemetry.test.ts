import { APPLIED_HIGH_RISK_WRITE } from "@tedix/api-contract/utils/codemode-execution-receipt";
import type { ResolvedProvider } from "@cloudflare/codemode";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createGatewayLedgerApi } from "../../test/gateway-ledger";
import { registerCodeModeTools } from "./codemode";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";
import type { AppTool, ServerContext } from "./server-context";
import { executeTool } from "./tool-execution";
import { preflightSecretEgress } from "./tool-execution-preflight";

const executeProgram = vi.hoisted(() =>
	vi.fn<
		(
			code: string,
			providers: ResolvedProvider[],
		) => Promise<{
			result: unknown;
			logs: string[];
		}>
	>(),
);

vi.mock("@cloudflare/codemode", async (importOriginal) => ({
	...(await importOriginal<typeof import("@cloudflare/codemode")>()),
	DynamicWorkerExecutor: class {
		execute = executeProgram;
	},
}));

vi.mock("./tool-execution", () => ({ executeTool: vi.fn() }));
vi.mock("./tool-execution-preflight", () => ({
	preflightSecretEgress: vi.fn(),
}));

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

function makeServerCtx(tools = [tool()]): ServerContext {
	return {
		env: {
			LOADER: {},
			ENVIRONMENT: "test",
			TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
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
		loadedTools: new Map(tools.map((row) => [row.toolId, row])),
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

async function registerCode(ctx: ServerContext) {
	let call: ((input: unknown) => Promise<CallToolResult>) | undefined;
	await registerCodeModeTools(
		{
			registerTool: (
				name: string,
				_config: unknown,
				handler: (input: unknown) => Promise<CallToolResult>,
			) => {
				if (name === "code") call = handler;
			},
		} as Parameters<typeof registerCodeModeTools>[0],
		ctx,
	);
	if (!call) throw new Error("Code Mode tool was not registered");
	return call;
}

describe("Code Mode execution guards", () => {
	const executeToolMock = vi.mocked(executeTool);

	beforeEach(() => {
		executeProgram.mockRejectedValue(new Error("Unexpected sandbox execution"));
		executeToolMock.mockResolvedValue({
			content: [],
			structuredContent: { ok: true },
			_meta: {},
		});
		vi.mocked(preflightSecretEgress).mockResolvedValue({
			denial: null,
			decision: undefined,
		});
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.resetAllMocks();
		vi.restoreAllMocks();
	});

	it("warns once per collision owner set while quarantining each request", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const collisionWarnings = () =>
			warn.mock.calls
				.map(([message]) => message)
				.filter(
					(message): message is string =>
						typeof message === "string" &&
						message.includes('"event":"tool_collision_quarantined"'),
				)
				.map((message) => JSON.parse(message));
		const owner = (prefix: string) =>
			tool({
				toolId: `${prefix}__soft_fail`,
				config: { _aggregateNamespace: "test" },
			});
		const first = owner("first");
		const second = owner("second");
		const third = owner("third");

		await registerCode(makeServerCtx([first, second]));
		const repeated = await registerCode(makeServerCtx([second, first]));
		expect(collisionWarnings()).toHaveLength(1);

		const response = await repeated({
			invocation: { callable: "test.soft_fail", args: {} },
		});
		expect(response.isError).toBe(true);
		expect(executeToolMock).not.toHaveBeenCalled();

		await registerCode(makeServerCtx([first, third]));
		expect(collisionWarnings()).toEqual([
			{
				component: "mcp.codemode",
				event: "tool_collision_quarantined",
				ownerKey: "test.soft_fail",
				owners: ["first__soft_fail", "second__soft_fail"],
			},
			{
				component: "mcp.codemode",
				event: "tool_collision_quarantined",
				ownerKey: "test.soft_fail",
				owners: ["first__soft_fail", "third__soft_fail"],
			},
		]);
	});

	it("keeps the registered guest-access write fact when the program fails after the call", async () => {
		const ctx = makeServerCtx([
			tool({
				config: {
					transport: "rpc",
					endpoint: "osShares/shares/revoke",
					_aggregateNamespace: "test",
				},
				writeCapability: "write",
			}),
		]);
		ctx.callerIdentity!.scopes = ["mcp:apps.admin"];
		executeProgram.mockImplementationOnce(async (_code, providers) => {
			await providers.find((provider) => provider.name === "test")!.fns
				.soft_fail!({});
			throw new Error("Failed to write the guide");
		});
		const call = await registerCode(ctx);
		const response = await call({
			code: "async () => { await test.soft_fail({}); throw new Error('Failed to write the guide'); }",
		});
		expect(response.isError).toBe(true);
		expect(response._meta?.[APPLIED_HIGH_RISK_WRITE]).toBe(true);
	});

	it.each([
		{
			result: {
				status: "removed",
				name: "Kai Berg",
				email: "kai.berg@example.test",
				stillOpensThrough: [],
			},
			applied: true,
		},
		{
			result: {
				status: "which_person",
				people: [
					{ name: "Kai Berg", email: "kai.berg@example.test" },
					{ name: "Kai Holm", email: "kai.holm@example.test" },
				],
			},
			applied: false,
		},
	])(
		"records the guest-access write only for removal ($result.status)",
		async ({ result, applied }) => {
			executeToolMock.mockResolvedValueOnce({
				content: [],
				structuredContent: result,
				_meta: {},
			});
			const ctx = makeServerCtx([
				tool({
					toolId: "test__remove_person_from_share",
					config: {
						transport: "rpc",
						endpoint: "osShares/shares/people/remove",
						_aggregateNamespace: "test",
					},
					writeCapability: "destructive",
				}),
			]);
			ctx.callerIdentity!.scopes = ["mcp:apps.admin"];
			const call = await registerCode(ctx);
			const response = await call({
				invocation: {
					callable: "test.remove_person_from_share",
					args: {
						resourceType: "output",
						resourceId: "5f39457d-b15e-4e26-98ed-5610f480bec3",
						person: result.status === "removed" ? "Berg" : "Kai",
					},
				},
			});
			expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
			expect(executeToolMock).toHaveBeenCalledTimes(1);
			expect(response._meta?.[APPLIED_HIGH_RISK_WRITE]).toBe(applied);
		},
	);

	it("stops queued identical writes after the first non-retryable conflict", async () => {
		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: "CONFLICT: STALE_ATTEMPT" }],
			structuredContent: null,
			_meta: {
				"tedix/error": { code: "CONFLICT", status: 409, retryable: false },
			},
			isError: true,
		});
		executeProgram.mockImplementationOnce(async (_code, providers) => {
			const write = providers.find((provider) => provider.name === "test")!.fns
				.soft_fail!;
			const result = await Promise.allSettled([write({}), write({})]);
			return { result, logs: [] };
		});
		const call = await registerCode(makeServerCtx());

		await call({
			code: "async () => Promise.allSettled([test.soft_fail({}), test.soft_fail({})])",
		});

		expect(executeToolMock).toHaveBeenCalledTimes(1);
	});

	it("allows one Home run event long poll per Code Mode call", async () => {
		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: "empty page" }],
			structuredContent: { events: [] },
			_meta: {},
		});
		executeProgram.mockImplementationOnce(async (_code, providers) => {
			const read = providers.find((provider) => provider.name === "test")!.fns
				.read_run_events!;
			await read({ waitMs: 28_000 });
			await read({ waitMs: 0 });
			for (let poll = 1; poll < 4; poll++) await read({ waitMs: 28_000 });
			return { result: null, logs: [] };
		});
		const ctx = makeServerCtx([
			tool({
				toolId: "test__read_run_events",
				config: {
					transport: "rpc",
					endpoint: "kernelRuntime/readRunEvents",
					_aggregateNamespace: "test",
				},
				inputSchema: {
					type: "object",
					properties: { waitMs: { type: "integer" } },
				},
				annotations: { readOnlyHint: true },
			}),
		]);
		ctx.appMetadata!.mcpConfig!.toolScopes = { read_run_events: [] };
		const call = await registerCode(ctx);

		const response = await call({
			code: "async () => { for (let poll = 0; poll < 4; poll++) await test.read_run_events({ waitMs: 28000 }); }",
		});

		expect(response.isError).toBe(true);
		expect(JSON.stringify(response.content)).toContain(
			"one read_run_events long poll per call",
		);
		expect(executeToolMock).toHaveBeenCalledTimes(2);
	});

	it("stops further dispatches after structured results spend the payload budget", async () => {
		executeToolMock.mockResolvedValue({
			content: [{ type: "text", text: "page preview" }],
			structuredContent: { rows: "x".repeat(500_000) },
			_meta: {},
		});
		executeProgram.mockImplementationOnce(async (_code, providers) => {
			const read = providers.find((provider) => provider.name === "test")!.fns
				.read_page!;
			for (let page = 0; page < 10; page++) await read({ page });
			return { result: null, logs: [] };
		});
		const ctx = makeServerCtx([
			tool({ toolId: "test__read_page", annotations: { readOnlyHint: true } }),
		]);
		ctx.appMetadata!.mcpConfig!.toolScopes = { read_page: [] };
		const call = await registerCode(ctx);

		const response = await call({
			code: "async () => { for (let page = 0; page < 10; page++) await test.read_page({ page }); }",
		});

		// Nine 500 KB responses cross the 4 MiB limit. The tenth read must not dispatch.
		expect(executeToolMock).toHaveBeenCalledTimes(9);
		expect(response.isError).toBe(true);
	});

	it("does not dispatch a structured call denied by the current capability scope", async () => {
		const ctx = makeServerCtx();
		ctx.appMetadata!.mcpConfig!.toolScopes = { soft_fail: ["mcp:read"] };
		const call = await registerCode(ctx);

		const response = await call({
			invocation: { callable: "test.soft_fail", args: {} },
		});

		expect(response.isError).toBe(true);
		expect(response.structuredContent).toMatchObject({
			error: "insufficient_scope",
			missing_scopes: ["mcp:read"],
		});
		expect(executeToolMock).not.toHaveBeenCalled();
	});

	it("allows discovery and billing recovery at the credit limit while gating metered calls", async () => {
		const recovery = (
			[
				["billing__use_usage_reset", "billing/useUsageReset"],
				["billing__grant_usage_reset", "billing/grantUsageReset"],
				["billing__get_billing_overview", "billing/getOverview"],
				["billing__create_top_up_checkout", "billing/createTopUpCheckout"],
				["billing__reset_credit_usage", "billing/resetCreditUsage"],
			] as const
		).map(([toolId, endpoint]) =>
			tool({
				toolId,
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
		const ctx = makeServerCtx([tool(), ...recovery, listResets]);
		ctx.appMetadata!.mcpConfig!.toolScopes = {
			soft_fail: [],
			reset_credit_usage: [],
			use_usage_reset: [],
			grant_usage_reset: [],
			get_billing_overview: [],
			create_top_up_checkout: [],
			list_usage_resets: [],
		};
		const billingScopes = ["mcp:settings.admin", "platform:admin"];
		Object.assign(ctx, {
			callerIdentity: {
				userId: "user-uuid",
				authType: "user",
				scopes: billingScopes,
			},
		});
		const creditLimit = "monthly_credit_limit_reached";
		const wallet = vi.fn(async () =>
			Response.json({ allowed: false, code: creditLimit }),
		);
		Object.assign(ctx.env, {
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			MCP_SUBSCRIPTIONS: { getByName: () => ({ fetch: wallet }) },
		});
		const call = await registerCode(ctx);

		const grantArgs = { expiresAt: "2027-01-31T00:00:00.000Z" };
		for (const invocation of [
			{ callable: "billing.use_usage_reset", args: {} },
			{ callable: "platform.grant_usage_reset", args: grantArgs },
			{ callable: "billing.get_billing_overview", args: {} },
			{
				callable: "billing.create_top_up_checkout",
				args: { packKey: "credits-1000" },
			},
			{ callable: "tedix.list_usage_resets", args: {} },
		]) {
			expect((await call({ invocation })).isError).not.toBe(true);
		}
		for (const code of [
			'async () => discover.search("billing")',
			"async () => codemode.__runtime()",
		]) {
			expect((await call({ code })).isError).not.toBe(true);
		}
		expect(wallet).not.toHaveBeenCalled();
		expect(executeToolMock).toHaveBeenCalledTimes(5);

		executeToolMock.mockClear();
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
			expect(refused.structuredContent).toMatchObject({
				error: expect.stringContaining(creditLimit),
			});
		}
		expect(wallet).toHaveBeenCalledTimes(3);
		expect(executeToolMock).not.toHaveBeenCalled();

		const acme = {
			organizationId: "org-acme",
			descopeTenantId: "tenant-acme",
			gatewaySlug: "acme-unified",
		};
		const mountedTools = (
			[
				["list_usage_resets", "billing/listUsageResets", true],
				["grant_usage_reset", "billing/grantUsageReset", false],
				["use_usage_reset", "billing/useUsageReset", false],
				["soft_fail", "test/softFail", false],
			] as const
		).map(([name, endpoint, readOnlyHint]) =>
			tool({
				toolId: `acme_unified_tedix__${name}`,
				config: {
					transport: "rpc",
					endpoint,
					_aggregateNamespace: "acme_unified_tedix",
					_multiOrgOrganizationId: acme.organizationId,
				},
				annotations: {
					readOnlyHint,
					destructiveHint: false,
				},
			}),
		);
		const connect = makeServerCtx(mountedTools);
		Object.assign(connect, {
			appSlug: "connect",
			callerIdentity: {
				userId: "user-uuid",
				authType: "oauth",
				scopes: billingScopes,
				verifiedMultiOrgOrganizations: [acme],
				connectDefaultOrganization: acme,
			},
		});
		Object.assign(connect.env, ctx.env, {
			API_SERVICE: { fetch: async () => Response.json({}) },
		});
		connect.appMetadata!.mcpConfig!.multiOrgConsent = true;
		connect.appMetadata!.mcpConfig!.toolScopes = {
			soft_fail: [],
			list_usage_resets: [],
			use_usage_reset: [],
			grant_usage_reset: [],
		};
		const connectCall = await registerCode(connect);

		wallet.mockClear();
		for (const invocation of [
			{ callable: "tedix.list_usage_resets", args: {} },
			{ callable: "billing.list_usage_resets", args: {} },
			{ callable: "platform.grant_usage_reset", args: grantArgs },
			{ callable: "billing.use_usage_reset", args: {} },
		]) {
			expect((await connectCall({ invocation })).isError).not.toBe(true);
		}
		expect(executeToolMock.mock.calls.at(-1)?.[1].toolId).toBe(
			"acme_unified_tedix__use_usage_reset",
		);

		executeToolMock.mockClear();
		const staffAlias = await connectCall({
			invocation: { callable: "tedix.grant_usage_reset", args: grantArgs },
		});
		expect(staffAlias.isError).toBe(true);
		expect(wallet).not.toHaveBeenCalled();

		const refused = await connectCall({
			invocation: { callable: "tedix.soft_fail", args: {} },
		});
		expect(refused.isError).toBe(true);
		expect(refused.structuredContent).toMatchObject({
			error: expect.stringContaining(creditLimit),
		});
		expect(wallet).toHaveBeenCalledTimes(1);
		expect(executeToolMock).not.toHaveBeenCalled();
	});

	it("cannot dispatch a paid inner tool over Connect without a proof", async () => {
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
			...makeServerCtx([paid]),
			appSlug: "tenant-unified",
			connectionAppSlug: "connect",
		};
		const call = await registerCode(ctx);

		await call({ code: "async () => test.soft_fail({})" });

		expect(executeToolMock).not.toHaveBeenCalled();
	});
});
