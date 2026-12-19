import { buildHomeSurfaceTools } from "./home-surface-tools";
import { copyCatalogTool } from "./catalog-projection";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { ChooseWorkToolResultSchema } from "@tedix/api-contract/schemas/work-tool-choice";
import {
	ListWorkAttemptCliProjectionResultSchema,
	WorkAttemptCliRowSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import * as z from "zod";
import { zodToStructuredOutputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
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
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";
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

import { executeTool } from "./tool-execution";
import { preflightSecretEgress } from "./tool-execution-preflight";
import { emitMcpAuditEvent, trackMcpEvent } from "./utils/analytics";
import { selectNativeStructuredContent } from "./utils/schema";

interface FakeRpcResult {
	status: number;
	data: Record<string, unknown>;
	tokensUsed?: number;
	providerConfirmation?: string;
	credentialReceipt?: import("./handler-types").RpcToolResult["credentialReceipt"];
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

it("keeps an emoji that starts at the 50th UTF-16 unit in the invoked preview", async () => {
	const agent = makeAgent({ status: 200, data: {} });
	const preview = `${"a".repeat(49)}😀`;
	vi.mocked(agent.toolHandler.buildTextContent).mockReturnValueOnce(
		`${preview} trailing text`,
	);

	const result = await executeTool(
		agent,
		makeTool(),
		{},
		{
			adapterScope: "primary",
			resultStrategy: "merge",
		},
	);

	expect(result._meta?.["openai/toolInvocation/invoked"]).toBe(preview);
});

describe("Work tool handler errors", () => {
	const options = {
		adapterScope: "all",
		resultStrategy: "first_success",
		executionId: "code-execution",
	} as const;

	it.each([
		["tedix__append_attempt_steps", "workItems/appendAttemptSteps"],
		["tedix__submit_evidence", "workItems/submitEvidence"],
	])(
		"marks a stale-Attempt refusal from %s as not retryable",
		async (toolId, endpoint) => {
			const agent = makeAgent({
				status: 409,
				data: {
					code: "CONFLICT",
					message: "STALE_ATTEMPT",
					data: { reason: "STALE_ATTEMPT", retryable: false },
				},
			});
			const result = await executeTool(
				agent,
				{ ...makeTool(), toolId, config: { transport: "rpc", endpoint } },
				{},
				options,
			);
			expect(result).toMatchObject({
				isError: true,
				_meta: {
					"tedix/error": { code: "CONFLICT", status: 409, retryable: false },
				},
			});
		},
	);

	it("passes a heartbeat refusal from oRPC to the Code Mode retry budget", async () => {
		const agent = makeAgent({
			status: 409,
			data: {
				code: "CONFLICT",
				message: "STALE_ATTEMPT",
				data: { retryable: false },
			},
		});
		const result = await executeTool(
			agent,
			{
				...makeTool(),
				toolId: "tedix__heartbeat_work_attempt",
				config: { transport: "rpc", endpoint: "workItems/heartbeatAttempt" },
			},
			{},
			options,
		);
		expect(result).toMatchObject({
			isError: true,
			_meta: {
				"tedix/error": { code: "CONFLICT", status: 409, retryable: false },
			},
		});
	});

	it.each(["summary", null, true, "unknown"])(
		"returns compact Work events for %s detail",
		async (detail) => {
			const agent = makeAgent({
				status: 200,
				data: {
					events: [{ id: "event-1", payload: { summary: "Work started" } }],
					nextSequence: null,
				},
			});
			const tool: AppTool = {
				...makeTool(),
				toolId: "tedix__list_work_item_events",
				config: { transport: "rpc", endpoint: "workItems/listEvents" },
			};

			const result = await executeTool(agent, tool, { detail }, options);

			expect(result.structuredContent).toEqual({
				events: [{ id: "event-1" }],
				nextSequence: null,
			});
		},
	);

	it("selects event fields using explicit array notation", async () => {
		const agent = makeAgent({
			status: 200,
			data: {
				events: [{ id: "event-1", payload: { summary: "Work started" } }],
				nextSequence: null,
			},
		});
		const result = await executeTool(
			agent,
			{
				...makeTool(),
				toolId: "tedix__list_work_item_events",
				config: { transport: "rpc", endpoint: "workItems/listEvents" },
			},
			{ _fields: ["events[].payload.summary"] },
			options,
		);
		expect(result.structuredContent).toEqual({
			events: [{ payload: { summary: "Work started" } }],
		});
	});

	it.each([false, true])(
		"returns a routing decision in the advertised shape (schema current: %s)",
		async (schemaCurrent) => {
			const creditPool = {
				id: "pool-1",
				name: "Startup credits",
				asOf: null,
				expiresAt: "2027-01-01T00:00:00.000Z",
				originalUsd: 100,
				remainingUsd: null,
				windowSpentUsd: null,
				windowElapsed: null,
				constraint: "missing balance",
			};
			const choice = {
				key: "codex/gpt",
				tool: "codex",
				model: "gpt",
				effort: null,
				attempts: 0,
				expectedCostUsd: null,
				measured: false,
			};
			const decision = {
				status: "ok",
				executor: "codex",
				confidence: null,
				probabilities: null,
				model: "tedix/measured-v1",
				latencyMs: 10,
				reason: "Prior results",
				scoring: {
					chosen: "codex/gpt",
					fallback: null,
					summary: "Only route",
					choices: [{ ...choice, creditPool }],
				},
			};
			const features = {
				difficulty: null,
				area: "mcp-gateway",
				size: "medium",
			};
			const returned = {
				...decision,
				features,
				scoring: {
					...decision.scoring,
					choices: [
						{ ...choice, creditPool: { ...creditPool, runwayHours: 6 } },
					],
				},
			};
			const agent = makeAgent({ status: 200, data: returned });
			// A schema stored before the API added features and runwayHours.
			const outputSchema = zodToStructuredOutputJsonSchema(
				ChooseWorkToolResultSchema.omit({ features: true }),
			) as Record<string, any>;
			const storedPool =
				outputSchema.properties.scoring.properties.choices.items.properties
					.creditPool;
			delete storedPool.properties.runwayHours;
			const tool: AppTool = {
				...makeTool(),
				toolId: "tedix__choose_work_tool",
				config: { transport: "rpc", endpoint: "agentTurnTriage/chooseTool" },
				schemaSource: "orpc",
				outputSchema: schemaCurrent
					? zodToStructuredOutputJsonSchema(ChooseWorkToolResultSchema)
					: outputSchema,
			};

			const result = await executeTool(agent, tool, {}, options);

			expect(result.isError).toBeFalsy();
			expect(result.structuredContent).toEqual(
				schemaCurrent ? returned : decision,
			);
			expect(agent.toolHandler.execute).toHaveBeenCalledTimes(1);
		},
	);

	it.each([false, true])(
		"returns Attempt CLI rows in the advertised shape (checkout repository declared: %s)",
		async (repositoryDeclared) => {
			const at = "2026-12-13T14:38:07.000Z";
			const row = {
				id: "00000000-0000-4000-8000-000000000001",
				attemptNumber: 1,
				runtimeState: "running",
				outcome: null,
				executorType: "external_agent",
				executorId: "agent",
				externalSessionKey: null,
				startedAt: at,
				heartbeatAt: at,
				expiresAt: null,
				finishedAt: null,
				summary: null,
			};
			const checkoutRepository = "example/web";
			const agent = makeAgent({
				status: 200,
				data: { data: [{ ...row, checkoutRepository }], nextCursor: null },
			});
			const schema = repositoryDeclared
				? ListWorkAttemptCliProjectionResultSchema
				: ListWorkAttemptCliProjectionResultSchema.extend({
						data: z
							.array(WorkAttemptCliRowSchema.omit({ checkoutRepository: true }))
							.max(100),
					});
			const result = await executeTool(
				agent,
				{
					...makeTool(),
					toolId: "tedix__list_work_attempt_cli_rows",
					config: {
						transport: "rpc",
						endpoint: "workItems/listAttemptCliProjection",
					},
					schemaSource: "orpc",
					outputSchema: zodToStructuredOutputJsonSchema(schema),
				},
				{},
				options,
			);
			expect(result.structuredContent).toEqual({
				data: [repositoryDeclared ? { ...row, checkoutRepository } : row],
				nextCursor: null,
			});
			expect(agent.toolHandler.execute).toHaveBeenCalledTimes(1);
		},
	);

	it("reports a response from a newer Work RPC against a stale schema without redispatching", async () => {
		const agent = makeAgent({
			status: 200,
			data: { data: [{ cancelledItemCount: 1 }], nextCursor: null },
		});
		const tool: AppTool = {
			...makeTool(),
			toolId: "tedix__list_work_cases",
			config: { transport: "rpc", endpoint: "workItems/listCases" },
			outputSchema: {
				type: "object",
				properties: {
					data: {
						type: "array",
						items: { type: "object", additionalProperties: false },
					},
				},
			},
		};

		const result = await executeTool(agent, tool, {}, options);

		expect(result).toMatchObject({
			isError: true,
			_meta: {
				"tedix/error": {
					code: "OUTPUT_SCHEMA_MISMATCH",
					status: 502,
					retryable: false,
				},
			},
		});
		expect(agent.toolHandler.execute).toHaveBeenCalledTimes(1);
		expect(trackSpy).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				success: false,
				errorCode: "OUTPUT_SCHEMA_MISMATCH",
			}),
		);
	});
});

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
});
