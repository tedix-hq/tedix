import { buildHomeSurfaceTools } from "./home-surface-tools";
import { copyCatalogTool } from "./catalog-projection";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { createGatewayLedgerApi } from "../../test/gateway-ledger";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { extractMcpTraceMeta } from "@tedix/mcp-shared/trace-context";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { mcpToolsListResultTransform } from "../mcp-result-transform";
import { registerDynamicTool } from "./widget-tool-registration";
import { wrapToolCallTelemetry } from "./middleware/telemetry";
import {
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	vi,
} from "vite-plus/test";
import { ToolHandler, type ToolExecutionContext } from "./handler";
import type { AppTool, ServerContext } from "./server-context";
import { enteredSpans } from "../../test/stubs/cloudflare-workers";

vi.mock("./utils/analytics", async () => {
	const actual =
		await vi.importActual<typeof import("./utils/analytics")>(
			"./utils/analytics",
		);
	return {
		...actual,
		trackMcpEvent: vi.fn(),
		emitMcpAuditEvent: vi.fn(),
	};
});

const createGenericTaskMock = vi.fn(async () => "task-row-1");
const setGenericTaskWorkflowIdMock = vi.fn(async () => {});
vi.mock("./generic-task-store", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./generic-task-store")>();
	return {
		...actual,
		createGenericTask: (...args: unknown[]) =>
			createGenericTaskMock(...(args as [])),
		setGenericTaskWorkflowId: (...args: unknown[]) =>
			setGenericTaskWorkflowIdMock(...(args as [])),
	};
});

import { executeTool, preflightSecretEgress } from "./tool-execution";
import { emitMcpAuditEvent, trackMcpEvent } from "./utils/analytics";
import { selectNativeStructuredContent } from "./utils/schema";

interface FakeRpcResult {
	status: number;
	data: Record<string, unknown>;
	tokensUsed?: number;
	providerConfirmation?: string;
	credentialReceipt?: import("./handler").RpcToolResult["credentialReceipt"];
	connectionRecovery?: import("@tedix/mcp-shared/tool-result").ConnectionRecovery;
	credentialMissing?: true;
	osGadgetTask?: {
		taskId: string;
		status: "working";
		ttlMs: null;
		pollIntervalMs: number;
	};
	readObservation?: Record<string, unknown>;
}

const trackSpy = trackMcpEvent as unknown as MockInstance;
const auditSpy = emitMcpAuditEvent as unknown as MockInstance;

beforeEach(() => {
	trackSpy.mockClear();
	auditSpy.mockClear();
	enteredSpans.length = 0;
});

function makeTool(): AppTool {
	return {
		id: "tool-row-id",
		toolId: "fetch_report",
		title: "Fetch Report",
		description: "Fetches a report",
		toolTypeId: "rpc",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		config: {
			transport: "rpc",
			endpoint: "reports/fetch",
		},
		icons: null,
		executionTaskSupport: null,
		annotations: null,
		meta: null,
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
	};
}

it("loads a shard definition before execution and applies the fresh connection policy", async () => {
	const full = makeTool();
	const placeholder = {
		...full,
		config: { ...full.config, _discoveryShard: true },
	};
	const agent = makeAgent({ status: 200, data: { executed: true } });
	const loadDiscoveryTool = vi.fn(async () => full);
	Object.assign(agent, { loadDiscoveryTool });
	const result = await executeTool(
		agent,
		placeholder,
		{},
		{ adapterScope: "primary", resultStrategy: "merge" },
	);
	expect(result.isError).not.toBe(true);
	expect(loadDiscoveryTool).toHaveBeenCalledExactlyOnceWith(placeholder);
	expect(agent.toolHandler.execute).toHaveBeenCalledOnce();

	Object.assign(agent, {
		appSlug: "connect",
		connectionAppSlug: "connect",
		loadDiscoveryTool: vi.fn(async () => ({
			...full,
			config: { transport: "rest", method: "POST", endpoint: "payments" },
		})),
	});
	await expect(
		executeTool(
			agent,
			placeholder,
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		),
	).rejects.toThrow(/payment|money|funds/i);
	expect(agent.toolHandler.execute).toHaveBeenCalledOnce();
});

it("binds Poppy credential access only to verified request attribution", async () => {
	const attribution = {
		clientId: "https://agent.example/agent.json",
		sessionId: "session-example",
	};
	const agent = {
		...makeAgent({ status: 200, data: {} }),
		callerIdentity: undefined,
		personalAgentSession: attribution,
	};
	const options = {
		adapterScope: "primary" as const,
		resultStrategy: "merge" as const,
	};
	await executeTool(agent, makeTool(), {}, options);
	expect(agent.toolHandler.execute).toHaveBeenLastCalledWith(
		{},
		expect.objectContaining({
			verifiedPoppyAppId: agent.appId,
			callerIdentity: undefined,
		}),
	);
	await executeTool(
		{
			...agent,
			personalAgentSession: undefined,
			requestMeta: {
				personalAgentSession: attribution,
				verifiedPoppyAppId: agent.appId,
			},
		},
		makeTool(),
		{},
		options,
	);
	expect(agent.toolHandler.execute).toHaveBeenLastCalledWith(
		{},
		expect.objectContaining({ verifiedPoppyAppId: undefined }),
	);
	// An unidentified visitor is a label, never a key to shared provider tools.
	await executeTool(
		{ ...agent, personalAgentSession: { kind: "unidentified" as const } },
		makeTool(),
		{},
		options,
	);
	expect(agent.toolHandler.execute).toHaveBeenLastCalledWith(
		{},
		expect.objectContaining({ verifiedPoppyAppId: undefined }),
	);
});

it("emits reconnect control only for the canonical unexecuted credential outcome", async () => {
	const options = {
		adapterScope: "primary" as const,
		resultStrategy: "merge" as const,
	};
	const connectionRecovery = {
		providerId: "calendar",
		connectionInstanceId: "11111111-1111-4111-8111-111111111111",
		scope: "user" as const,
		scopes: ["calendar"],
	};
	const missing = await executeTool(
		makeAgent({
			status: 401,
			data: { error: "Missing credential" },
			connectionRecovery,
			credentialMissing: true,
		}),
		makeTool(),
		{},
		options,
	);
	expect(missing.isError).toBe(true);
	expect(missing._meta?.["tedix/connectionRecovery"]).toEqual(
		connectionRecovery,
	);
	expect(missing._meta?.["tedix/credentialMissing"]).toBe(true);
	const credentialReceipt = {
		scope: "organization" as const,
		providerId: "calendar",
		organizationId: "org-1",
		connectionInstanceId: connectionRecovery.connectionInstanceId,
	};
	const success = await executeTool(
		makeAgent({
			status: 200,
			data: { ok: true },
			connectionRecovery,
			credentialReceipt,
		}),
		makeTool(),
		{},
		options,
	);
	expect(success._meta?.["tedix/connectionRecovery"]).toBeUndefined();
	expect(success._meta?.["com.tedix/credential"]).toEqual(credentialReceipt);
	expect(success.structuredContent).not.toHaveProperty("credentialReceipt");
	const arbitrary = await executeTool(
		makeAgent({
			status: 403,
			data: { error: "denied", connectionRecovery, credentialMissing: true },
		}),
		makeTool(),
		{},
		options,
	);
	expect(arbitrary._meta?.["tedix/connectionRecovery"]).toBeUndefined();
	expect(arbitrary._meta?.["tedix/credentialMissing"]).toBeUndefined();
});

function makeGmailSendTool(): AppTool {
	return {
		...makeTool(),
		toolId: "gmail_send",
		title: "Send email",
		config: {
			transport: "external",
			method: "POST",
			baseUrl: "https://gmail.googleapis.com",
			endpoint: "gmail/v1/users/me/messages/send",
			bodyEncoding: "gmail-rfc2822",
		},
	};
}

function makeGraphMaintenanceTool(): AppTool {
	return {
		...makeTool(),
		toolId: "graph_maintenance",
		title: "Graph Maintenance",
		config: {
			transport: "rpc",
			endpoint: "memoryGraph/graph/maintenance",
		},
	};
}

function makeAggregateTediMessageTool(): AppTool {
	return {
		...makeTool(),
		toolId: "cto__run_tedi_turn",
		title: "cto__run_tedi_turn",
		toolTypeId: "mcp",
		config: {
			transport: "mcp",
			mcpServerUrl: "https://cto.tedi.tedix.dev/mcp",
			mcpToolName: "run_tedi_turn",
			_aggregateTediId: "cto-tedi-id",
		},
	};
}

function makeOsGadgetRunTool(): AppTool {
	return {
		...makeTool(),
		toolId: "run_os_gadget",
		title: "Run OS App",
		config: {
			transport: "rpc",
			endpoint: "osWorkspaces/gadgets/run",
		},
	};
}

function makeAgent(result: FakeRpcResult): ServerContext {
	const toolHandler = {
		execute: vi.fn(async () => result),
		buildStructuredContent: vi.fn(
			(r: FakeRpcResult, _ctx: ToolExecutionContext) => r.data,
		),
		buildTextContent: vi.fn((r: FakeRpcResult) =>
			r.status >= 400 ? `Error: ${String(r.data.error)}` : "ok",
		),
	};

	return {
		env: {
			ENVIRONMENT: "test",
			GIT_SHA: "1234567890abcdef",
			API_SERVICE: { fetch: vi.fn(async () => Response.json({ json: {} })) },
		},
		ctx: { waitUntil: vi.fn() },
		appId: "app-uuid",
		appSlug: "test-app",
		app: {
			id: "app-uuid",
			slug: "test-app",
			name: "Test App",
			organizationId: "org-uuid",
		},
		appMetadata: null,
		appCapabilities: {},
		apiClient: { audit: createGatewayLedgerApi() },
		toolHandler,
		callerIdentity: {
			authType: "oauth",
			userId: "user-uuid",
			tediId: "tedi-uuid",
			clientId: "oauth-client-id",
			scopes: ["mcp:tools.call", "mcp:observe"],
		},
		traceId: "trace-uuid",
		connectionLabel: undefined,
		bearerToken: undefined,
		registeredTools: new Map(),
		registeredResources: new Map(),
		registeredResourceTemplates: new Map(),
		registeredPrompts: new Map(),
		registeredWidgetResourceUris: new Set(),
		toolOutputTemplates: new Map(),
	} as unknown as ServerContext;
}

describe("secret-egress preflight", () => {
	it("returns the structured denial before a downstream handler can run", async () => {
		const agent = {
			...makeAgent({ status: 200, data: { executed: true } }),
			apiClient: {
				mcpGovernance: {
					resolveSecretEgressPolicy: vi.fn(async () => ({ mode: "block" })),
				},
			},
		} as unknown as ServerContext;
		const tool = {
			...makeTool(),
			config: { transport: "external", endpoint: "tickets" },
		};
		const marker = ["ghp", "0123456789abcdefghij0123"].join("_");

		const result = await preflightSecretEgress(agent, tool, {
			body: `safe fake marker ${marker}`,
		});

		expect(result.denial).toMatchObject({
			isError: true,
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
		});
		expect(agent.toolHandler.execute).not.toHaveBeenCalled();
	});

	it("leaves ordinary arguments for the existing policy and execution path", async () => {
		const agent = makeAgent({ status: 200, data: { executed: true } });
		const tool = {
			...makeTool(),
			config: { transport: "external", endpoint: "tickets" },
		};

		expect(
			(await preflightSecretEgress(agent, tool, { body: "ordinary request" }))
				.denial,
		).toBeNull();
		expect(agent.toolHandler.execute).not.toHaveBeenCalled();
	});
});

it("preserves CMS file bytes as untrusted Code Mode data and sanitizes other MCP results", async () => {
	const sourceCommit = "abcdef0123".repeat(4);
	const path = "src/layouts/Base.astro";
	const content =
		"\uFEFF<!doctype html>\r\n<div><button>Grüße</button></div>\r\n";
	const data = {
		sourceCommit,
		path,
		content,
		summary: "<div>Theme file</div>",
	};
	const upstream = vi.fn(async (_input: unknown, init?: RequestInit) => {
		const request = JSON.parse(String(init?.body));
		const result =
			request.method === "server/discover"
				? { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }
				: { structuredContent: data, content: [] };
		return Response.json({
			jsonrpc: "2.0",
			id: request.id,
			result: { resultType: "complete", ...result },
		});
	});
	const agent = makeAgent({ status: 200, data: {} });
	Object.assign(agent, {
		toolHandler: new ToolHandler(),
		env: {
			...agent.env,
			CMS: { fetch: upstream },
			PLATFORM_SERVICE_TOKEN: "test",
		},
	});
	const tool = {
		...makeTool(),
		toolId: "cms_landing__read_theme_artifact_file",
		inputSchema: {
			type: "object" as const,
			properties: {
				sourceCommit: { type: "string", pattern: "^[a-f0-9]{40}$" },
			},
		},
		config: {
			transport: "mcp",
			mcpServerUrl: "https://builder.tedix.dev/mcp",
			mcpToolName: "read_theme_artifact_file",
		},
	};
	const args = { sourceCommit, path };
	const options = { adapterScope: "primary", resultStrategy: "merge" } as const;
	expect((await preflightSecretEgress(agent, tool, args)).denial).toBeNull();
	const result = await executeTool(agent, tool, args, {
		...options,
		executionId: "code-exec",
	});
	expect(result).toMatchObject({
		structuredContent: { ...data, summary: "Theme file" },
		_meta: { "com.tedix/trust": { integrity: "untrusted" } },
	});
	expect(result.content[0]?.text).not.toContain("<button>");
	const selected = await executeTool(
		agent,
		tool,
		{ ...args, _fields: ["content"] },
		{
			...options,
			executionId: "code-exec-with-selection",
		},
	);
	expect(selected.structuredContent).toEqual({ content });
	expect(selected.content[0]?.text).not.toContain("<button>");
	const sanitized = {
		...data,
		content: "\r\nGrüße\r\n",
		summary: "Theme file",
	};
	expect(
		(await executeTool(agent, tool, args, options)).structuredContent,
	).toMatchObject(sanitized);

	vi.stubGlobal("fetch", upstream);
	try {
		const external = {
			...tool,
			config: { ...tool.config, mcpServerUrl: "https://provider.example/mcp" },
		};
		expect(
			(
				await executeTool(agent, external, args, {
					...options,
					executionId: "other-code-exec",
				})
			).structuredContent,
		).toMatchObject(sanitized);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("counts native and inner attempts once, including failures, across UTC midnight", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(new Date("2026-01-01T23:59:59Z"));
		const agent = makeAgent({ status: 200, data: { ok: true } });
		const pending: Promise<unknown>[] = [];
		const fetch = vi.fn<
			(url: string, init: { body: string }) => Promise<Response>
		>(async () => Response.json({ ok: true }));
		const getByName = vi.fn<(name: string) => { fetch: typeof fetch }>(() => ({
			fetch,
		}));
		Object.assign(agent.env, { MCP_SUBSCRIPTIONS: { getByName } });
		agent.ctx.waitUntil = (promise) => {
			pending.push(promise);
		};
		const tool = makeTool();
		const options = {
			adapterScope: "primary",
			resultStrategy: "merge",
		} as const;
		const native = wrapToolCallTelemetry(
			tool.toolId,
			agent,
			(args) => executeTool(agent, tool, args, options),
			tool,
		);
		await native({}, {} as never);
		await executeTool(agent, tool, {}, { ...options, executionId: "inner" });
		await expect(
			executeTool(
				agent,
				{ ...tool, toolTypeId: "" },
				{},
				{ ...options, executionId: "failed-inner" },
			),
		).rejects.toThrow("no registered handler");
		vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
		await native({}, {} as never);
		await Promise.all(pending);
		expect(getByName.mock.calls.map(([name]) => name)).toEqual([
			"tool-call-counts:v1:2026-01-01",
			"tool-call-counts:v1:2026-01-01",
			"tool-call-counts:v1:2026-01-01",
			"tool-call-counts:v1:2026-01-02",
		]);
		expect(fetch).toHaveBeenCalledTimes(4);
		for (const [, init] of fetch.mock.calls)
			expect(JSON.parse(init.body)).toEqual({ toolName: "fetch_report" });
	} finally {
		vi.useRealTimers();
	}
});

it("traces native and Code Mode tool calls without recording tenant input", async () => {
	const agent = makeAgent({ status: 200, data: { content: "private result" } });
	const tool = makeTool();
	const args = { privateInput: "private request" };

	await executeTool(agent, tool, args, {
		adapterScope: "primary",
		resultStrategy: "merge",
	});
	await executeTool(agent, tool, args, {
		adapterScope: "primary",
		resultStrategy: "merge",
		executionId: "code-exec-uuid",
	});

	expect(enteredSpans).toEqual([
		{
			name: "tedix.mcp.tool_call",
			attributes: {
				"tedix.trace_id": "trace-uuid",
				"tedix.app_id": "app-uuid",
				"tedix.tool_id": "fetch_report",
			},
		},
		{
			name: "tedix.mcp.tool_call",
			attributes: {
				"tedix.trace_id": "trace-uuid",
				"tedix.app_id": "app-uuid",
				"tedix.tool_id": "fetch_report",
				"tedix.execution_id": "code-exec-uuid",
			},
		},
	]);
});

it("logs handler cause chains while preserving the MCP error result", async () => {
	const agent = makeAgent({ status: 200, data: {} });
	(agent.toolHandler.execute as unknown as MockInstance).mockRejectedValueOnce(
		new Error("handler unavailable for secret", {
			cause: new Error("upstream dropped secret"),
		}),
	);
	const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		const result = await executeTool(
			agent,
			makeTool(),
			{ privateInput: "secret" },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
			},
		);
		expect(result.isError).toBe(true);
		expect(errorSpy.mock.calls[0]?.[0]).toMatchObject({
			event: "tool_execution.handler_failed",
			appId: "app-uuid",
			toolName: "fetch_report",
			exception: {
				type: "Error",
				message: "Content omitted",
				cause: { type: "Error", message: "Content omitted" },
			},
		});
		expect(JSON.stringify(errorSpy.mock.calls[0]?.[0])).not.toContain("secret");
	} finally {
		errorSpy.mockRestore();
	}
});

it("routes a selected organization through its own caller context and rejects other tools", async () => {
	const base = makeAgent({ status: 200, data: { ok: true } });
	const agent = {
		...base,
		appSlug: "connect",
		app: { ...base.app, slug: "connect", organizationId: null },
		appMetadata: { mcpConfig: { multiOrgConsent: true } },
		callerIdentity: {
			...base.callerIdentity!,
			verifiedMultiOrgOrganizations: [
				{
					organizationId: "org-1",
					descopeTenantId: "tenant-1",
					gatewaySlug: "tedix",
				},
				{
					organizationId: "org-2",
					descopeTenantId: "tenant-2",
					gatewaySlug: "sample",
				},
			],
		},
	} as unknown as ServerContext;
	const tool = {
		...makeTool(),
		toolId: "sample__fetch_report",
		writeCapability: "read" as const,
		config: {
			transport: "rpc",
			endpoint: "reports/fetch",
			_multiOrgOrganizationId: "org-2",
		},
	};
	await executeTool(
		agent,
		tool,
		{},
		{ adapterScope: "primary", resultStrategy: "merge" },
	);
	expect(agent.toolHandler.execute).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			app: expect.objectContaining({ organizationId: "org-2" }),
			callerIdentity: expect.objectContaining({
				organizationId: "org-2",
				tediId: undefined,
				userId: "user-uuid",
				authType: "oauth",
				scopes: base.callerIdentity!.scopes,
			}),
		}),
	);
	expect(agent.callerIdentity?.tediId).toBe("tedi-uuid");
	// Exercise the real credential dispatch, not only the mocked handler context.
	const apiFetch = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const request =
				input instanceof Request ? input : new Request(input, init);
			expect(request.url).toContain("connections/fetchOrgToken");
			expect(request.headers.get("X-Tedix-Tedi-Id")).toBeNull();
			expect(request.headers.get("X-Tedix-Acting-User")).toBe("user-uuid");
			expect(request.headers.get("X-Tedix-Org-Id")).toBe("org-2");
			expect(await request.json()).toMatchObject({
				json: { organizationId: "org-2", userId: "user-uuid", scope: "user" },
			});
			return Response.json({
				json: { accessToken: "personal-provider-token" },
			});
		},
	);
	const providerFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
		expect(new Headers(init?.headers).get("Authorization")).toBe(
			"Bearer personal-provider-token",
		);
		return Response.json({ id: "calendar" });
	});
	vi.stubGlobal("fetch", providerFetch);
	try {
		const result = await executeTool(
			{
				...agent,
				env: {
					...agent.env,
					API_SERVICE: { fetch: apiFetch },
				} as unknown as CloudflareEnv,
				toolHandler: new ToolHandler(),
				callerIdentity: {
					...agent.callerIdentity!,
					scopes: ["connections.execute"],
				},
			},
			{
				...tool,
				config: {
					transport: "external",
					method: "GET",
					baseUrl: "https://graph.microsoft.com",
					endpoint: "v1.0/me/calendar",
					_multiOrgOrganizationId: "org-2",
					auth: {
						type: "connection",
						connectionId: "connect-human-routing-test",
						credentialScope: "user",
					},
				},
			},
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(result.isError).not.toBe(true);
		expect(apiFetch).toHaveBeenCalledTimes(1);
		expect(providerFetch).toHaveBeenCalledTimes(1);
	} finally {
		vi.unstubAllGlobals();
	}
	// An app inside the selected organization's mount keeps its own namespace.
	await expect(
		executeTool(
			agent,
			{ ...tool, toolId: "sample_reports__fetch_report" },
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		),
	).resolves.not.toHaveProperty("isError", true);
	for (const denied of [
		{ ...tool, config: { ...tool.config, _multiOrgOrganizationId: "other" } },
		{ ...tool, toolId: "tedix__fetch_report" },
		{ ...tool, toolId: "samplex__fetch_report" },
		{
			...tool,
			toolId: "unscoped",
			config: { transport: "rpc", endpoint: "reports/fetch" },
		},
	]) {
		await expect(
			executeTool(
				agent,
				denied,
				{},
				{ adapterScope: "primary", resultStrategy: "merge" },
			),
		).rejects.toThrow("outside the selected organizations");
	}
});

it.each([true, false, undefined])(
	"passes only the catalog read annotation to the provider: %s",
	async (readOnlyHint) => {
		const agent = makeAgent({ status: 200, data: { ok: true } });
		const tool = {
			...makeTool(),
			annotations: readOnlyHint === undefined ? null : { readOnlyHint },
		};
		await executeTool(
			agent,
			tool,
			{ readOnlyHint: true },
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(agent.toolHandler.execute).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ readOnlyHint: readOnlyHint === true }),
		);
	},
);

it("lets a write policy veto a provider's read-only hint for retries", async () => {
	const agent = makeAgent({ status: 200, data: { ok: true } });
	const tool = {
		...makeTool(),
		annotations: { readOnlyHint: true },
		meta: {
			"com.tedix/policy": {
				riskTier: "external_side_effect",
				blastRadius: "external_system",
			},
		},
	};
	await executeTool(
		agent,
		tool,
		{},
		{ adapterScope: "primary", resultStrategy: "merge" },
	);
	expect(agent.toolHandler.execute).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({ readOnlyHint: false }),
	);
});

describe("executeTool home soft-deadline ack (honest text on queued turns)", () => {
	it("attests a successful configured collection read outside model data", async () => {
		const tool = {
			...makeTool(),
			toolId: "get_message",
			writeCapability: "read" as const,
			annotations: { readOnlyHint: true },
			config: {
				transport: "mcp" as const,
				endpoint: "",
				auth: { type: "connection", connectionId: "google-gmail" },
				_sourceAppId: "00000000-0000-4000-8000-000000000001",
				_sourceAppSlug: "google-gmail",
				readCollection: "messages",
			},
		};
		const result = await executeTool(
			makeAgent({ status: 200, data: { id: "message-1" } }),
			tool,
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(result._meta["io.tedix/readCollection"]).toMatchObject({
			kind: "connected_collection_read",
			source: {
				appId: "00000000-0000-4000-8000-000000000001",
				appSlug: "google-gmail",
				toolName: "get_message",
				connectionProviderId: "google-gmail",
			},
			collection: "messages",
		});
		expect(result.structuredContent).toMatchObject({ id: "message-1" });
		expect(JSON.stringify(result.structuredContent)).not.toContain(
			"connected_collection_read",
		);
		const failed = await executeTool(
			makeAgent({ status: 503, data: { error: "unavailable" } }),
			tool,
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(failed._meta["io.tedix/readCollection"]).toBeUndefined();
	});

	it("latches the calling run on a declared sensitive read and withholds the result when it cannot", async () => {
		const latchRunSensitiveData = vi.fn(async () => ({
			known: true,
			latch: null,
		}));
		const base = makeAgent({ status: 200, data: { rows: [] } });
		const agent = {
			...base,
			callerIdentity: {
				...base.callerIdentity,
				authType: "service",
				skillRunId: "run-1",
			},
			apiClient: { mcpGovernance: { latchRunSensitiveData } },
		} as unknown as ServerContext;
		const tool = {
			...makeTool(),
			toolId: "list_salaries",
			sensitiveData: true,
			writeCapability: "read" as const,
			annotations: { readOnlyHint: true },
		};
		const result = await executeTool(
			agent,
			tool,
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
			},
		);
		expect(result.isError).toBeUndefined();
		expect(latchRunSensitiveData).toHaveBeenCalledWith({
			organizationId: "org-uuid",
			runRef: { kind: "skill_run", id: "run-1" },
			source: {
				appSlug: "test-app",
				toolId: "list_salaries",
				connectionProviderId: null,
				toolDeclaredSensitive: true,
			},
		});

		latchRunSensitiveData.mockRejectedValue(new Error("api down"));
		const withheld = await executeTool(
			agent,
			tool,
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
			},
		);
		expect(withheld.isError).toBe(true);
		expect(withheld.structuredContent).toBeNull();
		expect(withheld.content[0]?.text).toContain("withheld");
	});

	it("withholds an untrusted third-party read when the latch write fails", async () => {
		const latchRunSensitiveData = vi.fn(async () => {
			throw new Error("D1 unavailable");
		});
		const resolveConnectionSensitivity = vi.fn(async () => ({
			restricted: false,
		}));
		const base = makeAgent({ status: 200, data: { results: [{ url: "x" }] } });
		const agent = {
			...base,
			callerIdentity: {
				...base.callerIdentity,
				authType: "service",
				skillRunId: "run-research",
			},
			apiClient: {
				mcpGovernance: { latchRunSensitiveData, resolveConnectionSensitivity },
			},
		} as unknown as ServerContext;
		const tool = {
			...makeTool(),
			toolId: "firecrawl__firecrawl_search",
			writeCapability: "read" as const,
			annotations: { readOnlyHint: true },
			config: {
				transport: "mcp" as const,
				endpoint: "",
				auth: { type: "connection", connectionId: "firecrawl" },
				_sourceAppId: "00000000-0000-4000-8000-000000000002",
				_sourceAppSlug: "firecrawl",
			},
		};
		const result = await executeTool(
			agent,
			tool,
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(result.isError).toBe(true);
		expect(latchRunSensitiveData).toHaveBeenCalledTimes(2);
		expect(latchRunSensitiveData).toHaveBeenCalledWith(
			expect.objectContaining({
				source: expect.objectContaining({ untrustedSource: true }),
			}),
		);
		// An untrusted read latches unconditionally; the connection
		// classification is only consulted for first-party connected reads.
		expect(resolveConnectionSensitivity).not.toHaveBeenCalled();
	});

	it("records an unclassified read without guessing from the tool name", async () => {
		const tool = {
			...makeTool(),
			toolId: "search_threads",
			writeCapability: "read" as const,
			annotations: { readOnlyHint: true },
			config: {
				transport: "mcp" as const,
				endpoint: "",
				auth: { type: "connection", connectionId: "google-gmail" },
				_sourceAppId: "00000000-0000-4000-8000-000000000001",
				_sourceAppSlug: "google-gmail",
			},
		};
		const result = await executeTool(
			makeAgent({ status: 200, data: { threads: [] } }),
			tool,
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(result._meta["io.tedix/readCollection"]).toMatchObject({
			collection: null,
			source: { toolName: "search_threads" },
		});
		const write = await executeTool(
			makeAgent({ status: 200, data: { id: "message-1" } }),
			{
				...tool,
				writeCapability: "write",
				annotations: { readOnlyHint: false },
			},
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(write._meta["io.tedix/readCollection"]).toBeUndefined();
	});

	it("keeps a trusted read observation in protocol metadata, outside model data", async () => {
		const observation = { kind: "docs_file_observation", receiptId: "receipt" };
		const result = await executeTool(
			makeAgent({
				status: 200,
				data: { content: "hello" },
				readObservation: observation,
			}),
			makeTool(),
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(result._meta["io.tedix/readObservation"]).toEqual(observation);
		expect(result.structuredContent).toMatchObject({ content: "hello" });
	});
	function makeHomeEnqueueTool(): AppTool {
		const tool = makeTool();
		return {
			...tool,
			toolId: "ask",
			title: "ask",
			config: {
				transport: "rpc",
				endpoint: "kernelRuntime/enqueueMessage",
				_emitTaskLinkage: true,
			},
		};
	}

	it("prepends the ack text block when the RPC result is the queued shape", async () => {
		const agent = makeAgent({
			status: 200,
			data: {
				status: "queued",
				run: { id: "home_run_42", status: "running" },
				task: { id: "home_run_42", pollWith: "tasks/get" },
			},
		});
		const result = await executeTool(
			agent,
			makeHomeEnqueueTool(),
			{ content: "check my Gmail" },
			{ adapterScope: "primary", resultStrategy: "merge" },
		);

		expect(result.content).toHaveLength(2);
		expect(result.content[0]?.text).toBe(
			"Working on it — this turn continues in the background. Poll tasks/get with task id home_run_42 or read_home_run for the result; the Home transcript receives the answer when ready.",
		);
		// The JSON payload block is untouched, and the ack never leaks into
		// structuredContent (the run object stays exactly as returned).
		expect(result.content[1]?.text).toBe("ok");
		expect(result.structuredContent).toMatchObject({
			status: "queued",
			run: { id: "home_run_42", status: "running" },
		});
		expect(result.isError).toBeUndefined();
	});

	it("keeps fast-turn output identical (assistantMessage present → single block)", async () => {
		const agent = makeAgent({
			status: 200,
			data: {
				status: "needs_delegation",
				run: { id: "home_run_42", status: "completed" },
				assistantMessage: {
					id: "home_run_42:assistant",
					content: "Here is your answer.",
				},
			},
		});
		const result = await executeTool(
			agent,
			makeHomeEnqueueTool(),
			{ content: "check my Gmail" },
			{ adapterScope: "primary", resultStrategy: "merge" },
		);

		expect(result.content).toEqual([{ type: "text", text: "ok" }]);
	});

	it("never synthesizes the ack for tools without _emitTaskLinkage", async () => {
		const agent = makeAgent({
			status: 200,
			data: {
				status: "queued",
				run: { id: "home_run_42", status: "running" },
			},
		});
		const result = await executeTool(
			agent,
			makeTool(),
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);

		expect(result.content).toEqual([{ type: "text", text: "ok" }]);
	});
});

describe("executeTool provider completion evidence", () => {
	it("carries only a trusted adapter confirmation into structured content", async () => {
		const agent = makeAgent({
			status: 200,
			data: { id: "msg_1", threadId: "thread_1" },
			providerConfirmation: "gmail-message:msg_1",
		});
		const result = await executeTool(
			agent,
			makeGmailSendTool(),
			{ to: "recipient@example.com", subject: "Hello", body: "Body" },
			{ adapterScope: "primary", resultStrategy: "merge" },
		);

		expect(result.structuredContent).toMatchObject({
			id: "msg_1",
			completionEvidence: {
				operation: "gmail_send",
				status: "succeeded",
				providerConfirmation: "gmail-message:msg_1",
			},
		});
	});

	it("does not infer confirmation from a successful provider ID", async () => {
		const result = await executeTool(
			makeAgent({ status: 200, data: { id: "msg_1" } }),
			makeGmailSendTool(),
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);

		expect(result.structuredContent).not.toHaveProperty("completionEvidence");
	});

	it("omits completion evidence from declared reads", async () => {
		const result = await executeTool(
			makeAgent({
				status: 200,
				data: { id: "sample" },
				providerConfirmation: "provider-read",
			}),
			{ ...makeTool(), writeCapability: "read" },
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(result.structuredContent).toMatchObject({ id: "sample" });
		expect(result.structuredContent).not.toHaveProperty("completionEvidence");
	});
});

describe("executeTool Code Mode inner-call telemetry", () => {
	it("keeps direct first-party errors as MCP isError with structured code and status", async () => {
		const result = await executeTool(
			makeAgent({
				status: 404,
				data: {
					defined: false,
					code: "NOT_FOUND",
					status: 404,
					message: "Skill not found",
				},
			}),
			makeTool(),
			{},
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(result.isError).toBe(true);
		expect(result._meta?.["tedix/error"]).toEqual({
			code: "NOT_FOUND",
			status: 404,
		});
	});

	it("emits success false for status>=400 handler results with caller metadata", async () => {
		const agent = makeAgent({
			status: 500,
			data: { error: "upstream failed" },
		});
		const result = await executeTool(
			agent,
			makeTool(),
			{ reportId: "rpt-1" },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				executionId: "code-exec-uuid",
			},
		);

		expect(result.isError).toBe(true);
		expect(trackSpy).toHaveBeenCalledTimes(1);
		expect(auditSpy).toHaveBeenCalledTimes(1);
		const executeMock = agent.toolHandler.execute as unknown as MockInstance;
		expect(executeMock).toHaveBeenCalledTimes(1);
		expect(executeMock.mock.calls[0]?.[1]).toMatchObject({
			traceId: "trace-uuid",
			executionId: "code-exec-uuid",
		});
		expect(trackSpy.mock.calls[0]?.[1]).toMatchObject({
			eventType: "tool_call",
			appId: "app-uuid",
			appSlug: "test-app",
			organizationId: "org-uuid",
			toolName: "fetch_report",
			success: false,
			errorMessage: "Error: upstream failed",
			tediId: "tedi-uuid",
			userId: "user-uuid",
			clientId: "oauth-client-id",
			authType: "oauth",
			traceId: "trace-uuid",
			executionId: "code-exec-uuid",
			metadata: {
				delegationMode: "human_to_tedi",
				agentTediId: "tedi-uuid",
				subjectUserId: "user-uuid",
				oauthClientId: "oauth-client-id",
				grantedScopeCount: 2,
			},
		});
	});

	it("keeps a graph maintenance handle raw inside Code Mode", async () => {
		const agent = makeAgent({
			status: 200,
			data: {
				task: {
					id: "graph-gds-abc",
					status: "queued",
					createdAt: "2026-07-28T00:00:00.000Z",
					lastUpdatedAt: "2026-07-28T00:00:00.000Z",
					pollIntervalMs: 2500,
				},
			},
		});
		const result = await executeTool(
			agent,
			makeGraphMaintenanceTool(),
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				executionId: "code-exec-uuid",
				clientSupportsTasks: true,
			},
		);

		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toBeUndefined();
		expect(result.structuredContent).toMatchObject({
			task: { id: "graph-gds-abc", status: "queued" },
		});
	});

	it("does not reinterpret a graph-shaped result from another endpoint", async () => {
		const agent = makeAgent({
			status: 200,
			data: {
				task: {
					id: "graph-gds-spoofed",
					status: "queued",
					createdAt: "2026-07-28T00:00:00.000Z",
					lastUpdatedAt: "2026-07-28T00:00:00.000Z",
				},
			},
		});
		const result = await executeTool(
			agent,
			makeTool(),
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toBeUndefined();
	});
});

describe("executeTool graph maintenance MCP Task bridge", () => {
	it("publishes the native task marker for a top-level task-capable client", async () => {
		const agent = makeAgent({
			status: 200,
			data: {
				task: {
					id: "graph-gds-abc",
					status: "queued",
					createdAt: "2026-07-28T00:00:00.000Z",
					lastUpdatedAt: "2026-07-28T00:00:00.000Z",
					pollIntervalMs: 2500,
				},
			},
		});
		const result = await executeTool(
			agent,
			makeGraphMaintenanceTool(),
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toEqual({
			taskId: "graph-gds-abc",
			status: "working",
			createdAt: "2026-07-28T00:00:00.000Z",
			lastUpdatedAt: "2026-07-28T00:00:00.000Z",
			ttlMs: null,
			pollIntervalMs: 2500,
		});
		expect(result.structuredContent).toMatchObject({
			task: { id: "graph-gds-abc", status: "queued" },
		});
	});
});

describe("executeTool aggregate tedi MCP Task bridge", () => {
	it("publishes the trusted namespaced tedi task for a capable top-level caller", async () => {
		const agent = makeAgent({
			status: 200,
			data: {
				ok: true,
				pending: true,
				task: {
					id: "tedi:cto-tedi-id:run-42",
					pollWith: "tasks/get",
				},
			},
		});
		const result = await executeTool(
			agent,
			makeAggregateTediMessageTool(),
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toEqual({
			taskId: "tedi:cto-tedi-id:run-42",
			status: "working",
			createdAt: undefined,
			lastUpdatedAt: undefined,
			ttlMs: null,
			pollIntervalMs: 2500,
		});
	});

	it("keeps the task link as data for Code Mode inner calls", async () => {
		const agent = makeAgent({
			status: 200,
			data: {
				task: {
					id: "tedi:cto-tedi-id:run-42",
					pollWith: "tasks/get",
				},
			},
		});
		const result = await executeTool(
			agent,
			makeAggregateTediMessageTool(),
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				executionId: "code-exec-1",
				clientSupportsTasks: true,
			},
		);

		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toBeUndefined();
		expect(result.structuredContent).toMatchObject({
			task: { id: "tedi:cto-tedi-id:run-42" },
		});
	});
});

describe("executeTool governed OS Gadget MCP Task bridge", () => {
	const taskMarker = {
		taskId: "os-gadget-11111111-1111-4111-8111-111111111111",
		status: "working" as const,
		ttlMs: null,
		pollIntervalMs: 2_500,
	};

	function makeOsGadgetAgent(): ServerContext {
		return makeAgent({
			status: 200,
			data: {
				execution: {
					id: "11111111-1111-4111-8111-111111111111",
					status: "queued",
				},
			},
			osGadgetTask: taskMarker,
		});
	}

	it("publishes the internal marker without polluting structuredContent", async () => {
		const result = await executeTool(
			makeOsGadgetAgent(),
			makeOsGadgetRunTool(),
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toEqual(taskMarker);
		expect(result.structuredContent).toMatchObject({
			execution: {
				id: "11111111-1111-4111-8111-111111111111",
				status: "queued",
			},
		});
		expect(result.structuredContent).not.toHaveProperty("task");
	});

	it("keeps Code Mode inner calls synchronous and schema-valid", async () => {
		const result = await executeTool(
			makeOsGadgetAgent(),
			makeOsGadgetRunTool(),
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				executionId: "code-exec-1",
				clientSupportsTasks: true,
			},
		);

		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toBeUndefined();
		expect(result.structuredContent).not.toHaveProperty("task");
	});

	it("does not expose a task marker to clients without Tasks support", async () => {
		const result = await executeTool(
			makeOsGadgetAgent(),
			makeOsGadgetRunTool(),
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: false,
			},
		);

		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toBeUndefined();
		expect(result.structuredContent).not.toHaveProperty("task");
	});
});

describe("executeTool generic async task gate (_asyncTask + clientSupportsTasks)", () => {
	function makeAsyncTool(): AppTool {
		return {
			...makeTool(),
			toolId: "long_running_job",
			title: "Long Running Job",
			config: {
				transport: "rpc",
				endpoint: "jobs/run",
				_asyncTask: true,
			},
		};
	}

	function makeAsyncAgent(): ServerContext {
		const agent = makeAgent({ status: 200, data: { ok: true } });
		const workflowCreate = vi.fn(async () => ({ id: "wf-instance-1" }));
		(agent as unknown as { env: Record<string, unknown> }).env = {
			...agent.env,
			ENVIRONMENT: "test",
			GIT_SHA: "1234567890abcdef",
			DB: {},
			GENERIC_TASKS_WORKFLOW: { create: workflowCreate },
		};
		return agent;
	}

	beforeEach(() => {
		createGenericTaskMock.mockClear();
		setGenericTaskWorkflowIdMock.mockClear();
	});

	it("finishes submitting a generic task after the request disconnects", async () => {
		const agent = makeAsyncAgent();
		const disconnect = new AbortController();
		let markStarted!: () => void;
		const started = new Promise<void>((resolve) => (markStarted = resolve));
		let finishCreation!: (id: string) => void;
		const creation = new Promise<string>(
			(resolve) => (finishCreation = resolve),
		);
		createGenericTaskMock.mockImplementationOnce(() => {
			markStarted();
			return creation;
		});
		const execution = executeTool(
			agent,
			makeAsyncTool(),
			{ x: 1 },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
				signal: disconnect.signal,
			},
		);
		await started;
		expect(agent.ctx.waitUntil).toHaveBeenCalledTimes(1);
		disconnect.abort();
		finishCreation("task-row-1");
		const result = await execution;

		const marker = (result._meta as Record<string, unknown>)[
			"tedix/genericTask"
		] as Record<string, unknown> | undefined;
		expect(marker).toBeDefined();
		expect(String(marker?.taskId).startsWith("generic-")).toBe(true);
		expect(marker?.status).toBe("working");
		expect(createGenericTaskMock).toHaveBeenCalledTimes(1);
		// The workflow run binds the created row's internal id, not just the
		// (repeatable) public task handle.
		const workflowCreate = (
			agent.env as unknown as {
				GENERIC_TASKS_WORKFLOW: { create: MockInstance };
			}
		).GENERIC_TASKS_WORKFLOW.create;
		expect(workflowCreate).toHaveBeenCalledWith({
			params: { taskId: marker?.taskId, taskRowId: "task-row-1" },
		});
		// Workflow instance id is persisted onto the row after `workflow.create`.
		expect(setGenericTaskWorkflowIdMock).toHaveBeenCalledTimes(1);
		const [, persistedTaskId, , persistedWorkflowId] =
			setGenericTaskWorkflowIdMock.mock.calls[0] as unknown as [
				unknown,
				string,
				string,
				string,
			];
		expect(persistedTaskId).toBe(marker?.taskId);
		expect(persistedWorkflowId).toBe("wf-instance-1");
	});

	it("runs selected-organization tools synchronously so consent is not replayed later", async () => {
		const base = makeAsyncAgent();
		const agent = {
			...base,
			appSlug: "connect",
			app: { ...base.app, slug: "connect", organizationId: null },
			appMetadata: { mcpConfig: { multiOrgConsent: true } },
			callerIdentity: {
				...base.callerIdentity!,
				verifiedMultiOrgOrganizations: [
					{
						organizationId: "org-1",
						descopeTenantId: "tenant-1",
						gatewaySlug: "tedix",
					},
				],
			},
		} as unknown as ServerContext;
		const tool = {
			...makeAsyncTool(),
			toolId: "tedix__long_running_job",
			writeCapability: "read" as const,
			config: {
				transport: "rpc",
				endpoint: "reports/readSlowReport",
				_asyncTask: true,
				_multiOrgOrganizationId: "org-1",
			},
		};
		const result = await executeTool(
			agent,
			tool,
			{},
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);
		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toBeUndefined();
		expect(createGenericTaskMock).not.toHaveBeenCalled();
	});

	it("does not persist a workflow id when the GENERIC_TASKS_WORKFLOW binding is absent", async () => {
		const agent = makeAsyncAgent();
		(
			agent as unknown as { env: Record<string, unknown> }
		).env.GENERIC_TASKS_WORKFLOW = undefined;
		const result = await executeTool(
			agent,
			makeAsyncTool(),
			{ x: 1 },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		const marker = (result._meta as Record<string, unknown>)[
			"tedix/genericTask"
		] as Record<string, unknown> | undefined;
		expect(marker).toBeDefined();
		expect(createGenericTaskMock).toHaveBeenCalledTimes(1);
		// Binding-absent branch: task created without an executor, no workflow id.
		expect(setGenericTaskWorkflowIdMock).not.toHaveBeenCalled();
	});

	it("runs synchronously when the client did NOT opt into tasks", async () => {
		const agent = makeAsyncAgent();
		const result = await executeTool(
			agent,
			makeAsyncTool(),
			{ x: 1 },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: false,
			},
		);

		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toBeUndefined();
		expect(createGenericTaskMock).not.toHaveBeenCalled();
		// Normal synchronous tool output.
		expect(result.content[0]?.text).toBe("ok");
	});

	it("captures caller IDENTITY references from callerIdentity (no token, no scopes)", async () => {
		const agent = makeAsyncAgent();
		(agent as unknown as { connectionLabel?: string }).connectionLabel =
			"promptwatch";
		// A bearer token is present on the agent — it must not be forwarded.
		(agent as unknown as { bearerToken?: string }).bearerToken =
			"sk-secret-bearer";
		await executeTool(
			agent,
			makeAsyncTool(),
			{ x: 1 },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		expect(createGenericTaskMock).toHaveBeenCalledTimes(1);
		const [callArg] = createGenericTaskMock.mock.calls[0] as unknown as [
			{ caller?: Record<string, unknown> },
		];
		const caller = callArg.caller;
		expect(caller).toMatchObject({
			authType: "oauth",
			userId: "user-uuid",
			tediId: "tedi-uuid",
			organizationId: "org-uuid",
			clientId: "oauth-client-id",
			connectionLabel: "promptwatch",
		});
		// Negative: identity-only — no token/scopes/credentialMode captured.
		expect(caller).not.toHaveProperty("scopes");
		expect(caller).not.toHaveProperty("credentialMode");
		expect(caller).not.toHaveProperty("token");
		expect(caller).not.toHaveProperty("bearerToken");
		// The bearer token never appears anywhere in the create input.
		expect(JSON.stringify(callArg)).not.toContain("sk-secret-bearer");
	});

	it("degrades the captured caller to a bare service caller when callerIdentity is undefined", async () => {
		const agent = makeAsyncAgent();
		(agent as unknown as { callerIdentity?: unknown }).callerIdentity =
			undefined;
		await executeTool(
			agent,
			makeAsyncTool(),
			{ x: 1 },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		expect(createGenericTaskMock).toHaveBeenCalledTimes(1);
		const [callArg] = createGenericTaskMock.mock.calls[0] as unknown as [
			{ caller?: Record<string, unknown> },
		];
		// App-only org resolves (agent.app.organizationId) under a service caller.
		expect(callArg.caller).toEqual({
			authType: "service",
			organizationId: "org-uuid",
		});
	});

	it("does NOT defer a destructive tool (runs synchronously) absent the opt-in", async () => {
		const agent = makeAsyncAgent();
		const destructiveTool: AppTool = {
			...makeAsyncTool(),
			annotations: { destructiveHint: true },
		};
		const result = await executeTool(
			agent,
			destructiveTool,
			{ x: 1 },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		// Destructive default: no deferral, no task created, synchronous output.
		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toBeUndefined();
		expect(createGenericTaskMock).not.toHaveBeenCalled();
		expect(result.content[0]?.text).toBe("ok");
	});

	it("DOES defer a destructive tool when allowDestructiveAsync opt-in is set", async () => {
		const agent = makeAsyncAgent();
		const destructiveOptIn: AppTool = {
			...makeAsyncTool(),
			annotations: { destructiveHint: true },
			config: {
				transport: "rpc",
				endpoint: "jobs/run",
				_asyncTask: true,
				allowDestructiveAsync: true,
			},
		};
		const result = await executeTool(
			agent,
			destructiveOptIn,
			{ x: 1 },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		const marker = (result._meta as Record<string, unknown>)[
			"tedix/genericTask"
		];
		expect(marker).toBeDefined();
		expect(createGenericTaskMock).toHaveBeenCalledTimes(1);
	});

	it("does NOT defer an external-transport tool (Workflow can't inject the credential)", async () => {
		const agent = makeAsyncAgent();
		const externalTool: AppTool = {
			...makeAsyncTool(),
			config: {
				transport: "external",
				endpoint: "jobs/run",
				_asyncTask: true,
			},
		};
		const result = await executeTool(
			agent,
			externalTool,
			{ x: 1 },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		// External transport: deferral refused, runs synchronously, no task row.
		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toBeUndefined();
		expect(createGenericTaskMock).not.toHaveBeenCalled();
	});

	it("does NOT defer a caller-auth-forwarding tool (Workflow can't replay user authority)", async () => {
		const agent = makeAsyncAgent();
		const forwardAuthTool: AppTool = {
			...makeAsyncTool(),
			config: {
				transport: "rpc",
				endpoint: "jobs/run",
				_asyncTask: true,
				_forwardCallerAuth: true,
			},
		};
		const result = await executeTool(
			agent,
			forwardAuthTool,
			{ x: 1 },
			{
				adapterScope: "primary",
				resultStrategy: "merge",
				clientSupportsTasks: true,
			},
		);

		// Forwarded caller auth: deferral refused, runs synchronously under live
		// authority, no task row.
		expect(
			(result._meta as Record<string, unknown>)["tedix/genericTask"],
		).toBeUndefined();
		expect(createGenericTaskMock).not.toHaveBeenCalled();
	});
});

describe("native catalog execution capability", () => {
	it("passes the request-local callback once without tedi enrichment", async () => {
		const agent = makeAgent({ status: 200, data: {} });
		const callback = vi.fn(async () => ({
			results: [{ callable: "fictional.get_item" }],
			meta: {},
		}));
		Object.assign(agent, {
			toolHandler: new ToolHandler(),
			catalogTransport: callback,
			appMetadata: {
				mcpConfig: { tediPolicy: { enabled: true, tediId: "fictional-tedi" } },
			},
		});
		const row = {
			...makeTool(),
			config: { transport: "catalog", endpoint: "catalog/search" },
		};
		const result = await executeTool(
			agent,
			row,
			{ query: "item" },
			{ adapterScope: "primary", resultStrategy: "merge" },
		);
		expect(result.isError).not.toBe(true);
		expect(result.structuredContent).toMatchObject({
			results: [{ callable: "fictional.get_item" }],
		});
		expect(callback).toHaveBeenCalledOnce();
	});
	it("cannot enqueue catalog operations under an async workflow identity", async () => {
		createGenericTaskMock.mockClear();
		const callback = vi.fn(async () => ({}));
		const agent = makeAgent({ status: 200, data: {} });
		Object.assign(agent, { catalogTransport: callback });
		await expect(
			executeTool(
				agent,
				{
					...makeTool(),
					config: {
						transport: "catalog",
						endpoint: "catalog/search",
						_asyncTask: true,
					},
				},
				{},
				{
					adapterScope: "primary",
					resultStrategy: "merge",
					clientSupportsTasks: true,
				},
			),
		).rejects.toThrow("Catalog transport cannot run as an async task");
		expect(callback).not.toHaveBeenCalled();
		expect(createGenericTaskMock).not.toHaveBeenCalled();
	});
});

describe("Connect financial dispatch", () => {
	it.each([
		"billing/createInferenceCapacityCheckout",
		"billing/grantCredit",
		"billing/setProviderCapacitySponsorship",
	])(
		"allows billing links and grants through Connect: %s",
		async (endpoint) => {
			const agent = {
				...makeAgent({ status: 200, data: {} }),
				appSlug: "tenant-unified",
				connectionAppSlug: "connect",
			};
			const tool = {
				...makeTool(),
				toolId: "arbitrary_alias",
				config: { transport: "rpc", endpoint },
			};
			await executeTool(
				agent,
				tool,
				{},
				{ adapterScope: "all", resultStrategy: "merge" },
			);
			expect(agent.toolHandler.execute).toHaveBeenCalledTimes(1);
		},
	);
});

it("rejects classified provider dispatch from Connect before any upstream call", async () => {
	const tool = {
		...makeTool(),
		toolId: "provider__create_payment",
		writeCapability: "read" as const,
	};
	const normal = makeAgent({ status: 200, data: { ok: true } });
	const options = {
		adapterScope: "all" as const,
		resultStrategy: "merge" as const,
	};
	await executeTool(normal, tool, {}, options);
	expect(normal.toolHandler.execute).toHaveBeenCalledTimes(1);
	const plugin = {
		...makeAgent({ status: 200, data: {} }),
		connectionAppSlug: "connect",
	};
	await expect(executeTool(plugin, tool, {}, options)).rejects.toThrow(
		"unavailable through this connection",
	);
	expect(plugin.toolHandler.execute).not.toHaveBeenCalled();
});

describe("canonical cross-router action read-back", () => {
	function setup() {
		const writer: AppTool = {
			...makeTool(),
			toolId: "record_support_review",
			annotations: { readOnlyHint: false },
			config: { transport: "rpc", endpoint: "support/review" },
		};
		const reader: AppTool = {
			...makeTool(),
			id: "reader",
			toolId: "get_work_interaction",
			annotations: { readOnlyHint: true },
			config: { transport: "rpc", endpoint: "workInteractions/get" },
		};
		const base = makeAgent({
			status: 200,
			data: { workItemId: "review-work", interactionId: "review-1" },
		});
		const agent = {
			...base,
			loadedTools: new Map([
				[writer.toolId, writer],
				[reader.toolId, reader],
			]),
			callerIdentity: {
				...base.callerIdentity!,
				scopes: ["mcp:work.write", "mcp:messaging.read"],
			},
			appMetadata: {
				mcpConfig: { codeModeNamespaces: { workInteractions: "inbox" } },
			} as unknown as ServerContext["appMetadata"],
		};
		(agent.toolHandler.execute as unknown as MockInstance)
			.mockResolvedValueOnce({
				status: 200,
				data: { workItemId: "review-work", interactionId: "review-1" },
			})
			.mockResolvedValueOnce({
				status: 200,
				data: {
					request: {
						id: "review-1",
						workItemId: "review-work",
						kind: "coordination",
						requestedFromType: "user",
						prompt: "Saved review",
						state: "open",
					},
				},
			});
		return { agent, writer, reader };
	}
	const options = {
		adapterScope: "primary" as const,
		resultStrategy: "merge" as const,
	};
	it("reads the canonical first-party endpoint in its own aliased namespace", async () => {
		const { agent, writer } = setup();
		const result = await executeTool(
			agent,
			writer,
			{ summary: "Daily review" },
			options,
		);
		expect(result.structuredContent).toMatchObject({
			actionReceipt: {
				verified: true,
				state: "internal review present, open; delivery unverified",
			},
		});
		expect(agent.toolHandler.execute).toHaveBeenCalledTimes(2);
	});
	it("keeps the reader's messaging scope instead of borrowing the writer's work scope", async () => {
		const { agent, writer } = setup();
		agent.callerIdentity!.scopes = ["mcp:work.write"];
		const result = await executeTool(
			agent,
			writer,
			{ summary: "Daily review" },
			options,
		);
		expect(result.structuredContent).toMatchObject({
			actionReceipt: { verified: false },
		});
		expect(agent.toolHandler.execute).toHaveBeenCalledTimes(1);
	});
	it("keeps the caller's endpoint ceiling on the canonical reader", async () => {
		const { agent, writer } = setup();
		agent.callerIdentity!.mcpEndpoints = ["support/review"];
		const result = await executeTool(
			agent,
			writer,
			{ summary: "Daily review" },
			options,
		);
		expect(result.structuredContent).toMatchObject({
			actionReceipt: { verified: false },
		});
		expect(agent.toolHandler.execute).toHaveBeenCalledTimes(1);
	});
	it.each(["mutating", "external", "foreign-mount"])(
		"rejects a %s read-back candidate",
		async (kind) => {
			const { agent, writer, reader } = setup();
			if (kind === "mutating") reader.annotations = { readOnlyHint: false };
			if (kind === "external")
				reader.config = {
					...reader.config,
					transport: "external",
					_aggregateNamespace: "support",
				};
			if (kind === "foreign-mount")
				reader.config = {
					...reader.config,
					_multiOrgOrganizationId: "other-org",
				};
			const result = await executeTool(
				agent,
				writer,
				{ summary: "Daily review" },
				options,
			);
			expect(result.structuredContent).toMatchObject({
				actionReceipt: { verified: false },
			});
			expect(agent.toolHandler.execute).toHaveBeenCalledTimes(1);
		},
	);
});

describe("response field selection dispatch", () => {
	it("keeps the independent Check brief and delivery version on the default Work read", async () => {
		const id = "00000000-0000-4000-8000-000000000001";
		const reviewOfWorkItemId = "00000000-0000-4000-8000-000000000002";
		const check = {
			id,
			title: "Check: Restore Work reads",
			disposition: "accepted",
			workKind: "research",
			reviewOfWorkItemId,
			description:
				"Verify the delivered commit using the evidence on the original Work.",
			acceptanceContract: {
				doneLooksLike: "Record an independent verdict.",
				version: 1,
			},
		};
		const review = {
			reviewStep: "check",
			reviewVersion: "commits 0123456789abcdef0123456789abcdef01234567",
		};
		const agent = makeAgent({
			status: 200,
			data: {
				workItem: {
					...check,
					metadata: { ...review, reviewExcludedSessionId: "private-session" },
				},
				comments: [{ body: "A private Work comment" }],
			},
		});
		const tool = copyCatalogTool({
			...makeTool(),
			config: { transport: "rpc", endpoint: "workItems/getById" },
		});
		const compact = await executeTool(
			agent,
			tool,
			{ id },
			{
				adapterScope: "all",
				resultStrategy: "first_success",
				executionId: "dispatcher-work-read",
			},
		);
		expect(compact.structuredContent).toEqual({
			workItem: { ...check, metadata: review },
		});
	});

	it.each([undefined, "work-read-execution"])(
		"uses the Work event summary by default and keeps full detail and its cursor (%s)",
		async (executionId) => {
			const event = {
				id: "event-id",
				workItemId: "work-id",
				eventType: "comment",
				occurredAt: "2026-12-01T10:00:00Z",
				sequence: 1,
				attemptId: null,
				payload: { body: "A private Work comment" },
			};
			const data = { events: [event], nextSequence: null };
			const agent = makeAgent({ status: 200, data });
			const tool = copyCatalogTool({
				...makeTool(),
				config: { transport: "rpc", endpoint: "workItems/listEvents" },
				outputSchema: {
					type: "object",
					required: ["events", "nextSequence"],
					$defs: { event: { type: "object", required: ["payload"] } },
					properties: {
						events: {
							type: "array",
							items: { $ref: "#/$defs/event" },
						},
						nextSequence: { type: ["integer", "null"] },
					},
				},
			});
			const options = {
				adapterScope: "all" as const,
				resultStrategy: "first_success" as const,
				executionId,
			};
			const { payload, ...summary } = event;
			const compact = await executeTool(agent, tool, {}, options);
			expect(compact.structuredContent).toEqual({
				events: [summary],
				nextSequence: null,
			});
			expect(compact.content).toEqual([
				{ type: "text", text: JSON.stringify(compact.structuredContent) },
			]);
			expect(
				selectNativeStructuredContent(
					tool.outputSchema,
					data,
					compact.structuredContent,
					true,
				),
			).toEqual({ full: data, selected: compact.structuredContent });
			const full = await executeTool(agent, tool, { detail: "full" }, options);
			expect(full.structuredContent).toEqual(data);
			expect(agent.toolHandler.execute).toHaveBeenLastCalledWith(
				{},
				expect.objectContaining({ config: tool.config }),
			);
			if (executionId) {
				const selected = await executeTool(
					agent,
					tool,
					{ _fields: ["events.payload"] },
					options,
				);
				expect(selected.structuredContent).toEqual({ events: [{ payload }] });
			}
		},
	);

	it.each([undefined, "execution-fields"])(
		"selects fields on native and Code Mode calls (%s)",
		async (executionId) => {
			const agent = makeAgent({
				status: 200,
				data: {
					data: [{ id: "1", title: "é", body: "x".repeat(30_000) }],
					extra: true,
				},
			});
			const result = await executeTool(
				agent,
				makeTool(),
				{ _fields: ["data.id", "data.title"] },
				{ adapterScope: "all", resultStrategy: "first_success", executionId },
			);
			expect(result.isError).toBeUndefined();
			expect(result.structuredContent).toEqual({
				data: [{ id: "1", title: "é" }],
			});
			expect(result.content).toEqual([
				{ type: "text", text: JSON.stringify(result.structuredContent) },
			]);
			const metrics = result._meta?.["tedix/fieldSelection"];
			expect(metrics).toMatchObject({
				responseBytesAfter: new TextEncoder().encode(
					JSON.stringify(result.structuredContent),
				).length,
			});
			expect(
				(metrics as { responseBytesBefore: number }).responseBytesBefore,
			).toBeGreaterThan(30_000);
			if (executionId)
				expect(trackSpy).toHaveBeenCalledWith(
					agent.env,
					expect.objectContaining({
						eventType: "tool_call",
						...(metrics as object),
					}),
				);
		},
	);
	it("keeps errors visible when requested paths are missing", async () => {
		const result = await executeTool(
			makeAgent({ status: 403, data: { error: "denied" } }),
			makeTool(),
			{ _fields: ["id"] },
			{ adapterScope: "all", resultStrategy: "first_success" },
		);
		expect(result.isError).toBe(true);
		expect(result.structuredContent).toMatchObject({ error: "denied" });
	});
});

const reportOutputSchema = {
	type: "object" as const,
	properties: {
		id: { type: "string" },
		title: { type: "string" },
		body: { type: "string" },
	},
	required: ["id", "title"],
	additionalProperties: false,
};

it.each([
	["object", "legacy"],
	["array", "legacy"],
	["array", "2026-07-28"],
] as const)(
	"serves _fields to a strict MCP client for an %s result over %s",
	async (root, protocol) => {
		const report = { id: "1", title: "é", body: "large" };
		const tool = makeTool();
		tool.outputSchema =
			root === "object"
				? reportOutputSchema
				: { type: "array", items: reportOutputSchema };
		const data = root === "object" ? report : { data: [report] };
		const agent = makeAgent({ status: 200, data });
		const legacyArray = root === "array" && protocol === "legacy";
		const client = new Client(
			{ name: "strict-fields-client", version: "1" },
			{
				jsonSchemaValidator: new AjvJsonSchemaValidator(),
				versionNegotiation: {
					mode: protocol === "legacy" ? protocol : { pin: protocol },
				},
			},
		);
		const serverInfo = { name: "fields-test", version: "1" };
		try {
			await client.connect(
				new StreamableHTTPClientTransport(new URL("https://test.local/mcp"), {
					fetch: async (input, init) => {
						const request = new Request(input, init);
						request.headers.set("x-tedix-auth-type", "oauth");
						request.headers.set("x-tedix-auth-scopes", "mcp:tools.call");
						const server = createMcpServer(serverInfo);
						await registerDynamicTool(
							{
								...agent,
								server,
								requestMeta:
									request.method === "POST"
										? extractMcpTraceMeta(await request.clone().json())
										: undefined,
								appToolIds: new Set(),
								loadedTools: new Map(),
								registeredTools: new Map(),
							},
							tool,
						);
						return mountMcp(server, request, {
							discover: { serverInfo, capabilities: { tools: {} } },
							resultTransform: mcpToolsListResultTransform(
								[tool],
								{ toolScopes: { [tool.toolId]: ["mcp:tools.call"] } },
								request.headers,
							),
						});
					},
				}),
			);
			const { tools } = await client.listTools();
			expect(
				tools.find(({ name }) => name === tool.toolId)?.outputSchema,
			).toEqual(legacyArray ? undefined : tool.outputSchema);

			const paths =
				root === "array" ? ["data.id", "data.title"] : ["id", "title"];
			const selected = await client.callTool({
				name: tool.toolId,
				arguments: { _fields: paths },
			});
			expect(selected.isError).not.toBe(true);
			const projected = { id: "1", title: "é" };
			const expected = legacyArray
				? { data: [projected] }
				: root === "array"
					? [projected]
					: projected;
			expect(selected.structuredContent).toEqual(expected);
			expect(selected.content).toEqual([
				{ type: "text", text: JSON.stringify(expected) },
			]);
			expect(trackSpy).toHaveBeenCalledWith(
				agent.env,
				expect.objectContaining({
					eventType: "tool_call",
					responseBytesBefore: legacyArray ? 49 : root === "array" ? 40 : 38,
					responseBytesAfter: legacyArray ? 34 : root === "array" ? 25 : 23,
				}),
			);

			const fallback = await client.callTool({
				name: tool.toolId,
				arguments: { _fields: paths.slice(0, 1) },
			});
			expect(fallback.isError).not.toBe(true);
			const complete = legacyArray
				? data
				: root === "array"
					? [report]
					: report;
			expect(fallback.structuredContent).toEqual(
				legacyArray ? { data: [{ id: "1" }] } : complete,
			);
			const unselected = await client.callTool({ name: tool.toolId });
			expect(unselected.structuredContent).toEqual(complete);

			const codeMode = await executeTool(
				agent,
				tool,
				{ _fields: paths.slice(0, 1) },
				{
					adapterScope: "all",
					resultStrategy: "first_success",
					executionId: "execution-fields",
				},
			);
			expect(codeMode.structuredContent).toEqual(
				root === "array" ? { data: [{ id: "1" }] } : { id: "1" },
			);
		} finally {
			await client.close();
		}
	},
);

it("hook context rechecks each source scope and preserves other readable sources", async () => {
	const id = "11111111-1111-4111-8111-111111111111";
	const agent = makeAgent({
		status: 200,
		data: {
			workItem: {
				id,
				title: "Fictional work",
				orgId: "org-uuid",
				disposition: "accepted",
			},
			comments: [],
		},
	});
	const sourceExecute = agent.toolHandler.execute;
	vi.mocked(sourceExecute).mockImplementation(async (input, context) =>
		context.config.transport === "projection"
			? new ToolHandler().execute(input, context)
			: {
					status: 200,
					data: {
						workItem: {
							id,
							title: "Fictional work",
							orgId: "org-uuid",
							disposition: "accepted",
						},
						comments: [],
					},
				},
	);
	const work = {
		...makeTool(),
		toolId: "work__get_work_items_by_id",
		config: {
			transport: "rpc",
			endpoint: "workItems/getById",
			_aggregateNamespace: "work",
		},
		annotations: { readOnlyHint: true },
		writeCapability: "read" as const,
	};
	const lessons = {
		...makeTool(),
		toolId: "agent__get_agent_session_lessons",
		config: {
			transport: "rpc",
			endpoint: "agentTurnTriage/getSessionLessons",
			_aggregateNamespace: "agent",
		},
		annotations: { readOnlyHint: true },
		writeCapability: "read" as const,
	};
	const scoped = {
		...agent,
		callerIdentity: { ...agent.callerIdentity!, scopes: ["mcp:work.read"] },
		loadedTools: new Map([
			[work.toolId, work],
			[lessons.toolId, lessons],
		]),
	};
	const hook = buildHomeSurfaceTools().find(
		(tool) => tool.toolId === "home__read_turn_context",
	)!;
	const result = await executeTool(
		scoped,
		hook,
		{ workItemId: id, lessons: { harness: "claude-code" } },
		{ adapterScope: "primary", resultStrategy: "first_success" },
	);
	expect(result.isError).not.toBe(true);
	expect(result.structuredContent).toMatchObject({
		work: { item: { id, title: "Fictional work" } },
		lessons: { unavailable: true },
	});
	expect(agent.toolHandler.execute).toHaveBeenCalledTimes(2);
	expect(agent.toolHandler.execute).toHaveBeenCalledWith(
		{ id },
		expect.objectContaining({ toolId: work.toolId }),
	);
});
