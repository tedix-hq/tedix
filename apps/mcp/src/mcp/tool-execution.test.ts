import type { z } from "zod";
import { outputsContract } from "@tedix/api-contract/contracts/os-workspaces-outputs";
import { ListDispatcherHealthResultSchema } from "@tedix/api-contract/schemas/dispatcher-health";
import { ChooseWorkToolResultSchema } from "@tedix/api-contract/schemas/work-tool-choice";
import { zodToStructuredOutputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import {
	CMS_DRAFT_PREVIEW_META_KEY,
	CMS_DRAFT_PREVIEW_REQUEST_META_KEY,
} from "@tedix/mcp-shared/tool-result";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createGatewayLedgerApi } from "../../test/gateway-ledger";
import { createExecutionRefs } from "./codemode-credit-admission";
import { buildNamespaceGroups } from "./codemode-namespace-groups";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";
import { ToolHandler } from "./handler";
import { buildTextContent } from "./handler-content";
import type { RpcToolResult } from "./handler-types";
import { withReadDetail } from "./read-detail";
import type { AppTool, ServerContext } from "./server-context";
import { executeTool } from "./tool-execution";
import { preflightSecretEgress } from "./tool-execution-preflight";
import { trackMcpEvent } from "./utils/analytics";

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

const primaryOptions = {
	adapterScope: "primary",
	resultStrategy: "merge",
} as const;

beforeEach(() => {
	vi.mocked(trackMcpEvent).mockClear();
});

function makeTool(
	toolId = "fetch_report",
	endpoint = "reports/fetch",
): AppTool {
	return {
		id: "tool-row-id",
		toolId,
		title: "Fetch Report",
		description: "Fetches a report",
		toolTypeId: "rpc",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		config: {
			transport: "rpc",
			endpoint,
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

function makeAgent(result: RpcToolResult): ServerContext {
	const toolHandler = {
		execute: vi.fn(async () => result),
		buildStructuredContent: (response: RpcToolResult) => response.data,
		buildTextContent: vi.fn(() => "Report response"),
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

	const result = await executeTool(agent, makeTool(), {}, primaryOptions);

	expect(result._meta?.["openai/toolInvocation/invoked"]).toBe(preview);
});

it.each([
	{ transport: "rpc", schemaSource: "orpc", prefix: "#/" },
	{ transport: "mcp", schemaSource: "mcp", prefix: "" },
] as const)(
	"deduplicates $transport schema drift while stripping every result",
	async ({ transport, schemaSource, prefix }) => {
		const tool: AppTool = {
			...makeTool(`schema_drift_${transport}`),
			config: { transport, endpoint: "reports/fetch" },
			schemaSource,
			outputSchema: {
				type: "object",
				properties: { report: { type: "string" } },
				required: ["report"],
				additionalProperties: false,
			},
		};
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const call = async (
				extra: Record<string, number>,
				appId = "app-uuid",
				toolId = tool.toolId,
			) => {
				const agent = makeAgent({
					status: 200,
					data: { report: "ready", ...extra },
				});
				const result = await executeTool(
					{ ...agent, appId },
					{ ...tool, toolId },
					{},
					primaryOptions,
				);
				expect(result.structuredContent).toEqual({ report: "ready" });
			};

			await call({ extraA: 1, extraB: 2 });
			await call({ extraB: 3, extraA: 4 });
			await call({ extraA: 1 });
			await call({ extraA: 1, extraB: 2 }, "other-app");
			await call({ extraA: 1, extraB: 2 }, "app-uuid", "other-tool");

			const driftWarnings = warn.mock.calls
				.map(([entry]) => entry)
				.filter(
					(entry) => entry?.event === "tool_execution.output_schema_drift",
				);
			expect(driftWarnings).toMatchObject([
				{
					appId: "app-uuid",
					toolName: tool.toolId,
					droppedFields: [prefix + "extraA", prefix + "extraB"],
				},
				{
					appId: "app-uuid",
					toolName: tool.toolId,
					droppedFields: [prefix + "extraA"],
				},
				{
					appId: "other-app",
					toolName: tool.toolId,
					droppedFields: [prefix + "extraA", prefix + "extraB"],
				},
				{
					appId: "app-uuid",
					toolName: "other-tool",
					droppedFields: [prefix + "extraA", prefix + "extraB"],
				},
			]);
		} finally {
			warn.mockRestore();
		}
	},
);

it("preserves an upstream MCP error outside the tool's success schema", async () => {
	const agent = makeAgent({ status: 502, data: { error: "File unavailable" } });
	const tool: AppTool = {
		...makeTool(),
		config: { transport: "mcp", endpoint: "read_theme_artifact_file" },
		schemaSource: "mcp",
		outputSchema: {
			type: "object",
			properties: { content: { type: "string" } },
			required: ["content"],
			additionalProperties: false,
		},
	};

	const result = await executeTool(agent, tool, {}, primaryOptions);

	expect(result).toMatchObject({
		isError: true,
		structuredContent: { error: "File unavailable" },
	});
});

it.each([
	{
		endpoint: "osWorkspaces/workspaces/list",
		key: "items",
		text: "description",
		page: { truncated: true },
	},
	{
		endpoint: "tedis/list",
		key: "data",
		text: "personality",
		page: { pagination: { hasMore: true } },
	},
	{
		endpoint: "projects/list",
		key: "data",
		text: "description",
		page: { pagination: { hasMore: true } },
	},
])(
	"compacts $endpoint and keeps exact field and full reads",
	async ({ endpoint, key, text, page }) => {
		const description = `First line
${"more text ".repeat(100)}`;
		const rows = [
			{
				id: "older",
				name: "Older",
				status: endpoint === "tedis/list" ? "paused" : "archived",
				[text]: description,
				metadata: { retained: true },
			},
			{
				id: "current",
				name: "Current",
				status: "active",
				[text]: null,
				metadata: null,
			},
		];
		const payload = { [key]: rows, ...page };
		const agent = makeAgent({ status: 200, data: payload });
		const tool = withReadDetail({
			...makeTool("list_entries", endpoint),
			outputSchema: {
				type: "object",
				required: [key, ...Object.keys(page)],
				properties: {
					[key]: {
						type: "array",
						items: { type: "object", required: ["metadata"] },
					},
					...(key === "items"
						? { truncated: { type: "boolean" } }
						: { pagination: { type: "object" } }),
				},
			},
		});
		const read = (args: Record<string, unknown>, executionId?: string) =>
			executeTool(agent, tool, args, { ...primaryOptions, executionId });
		const compactRows = rows.map(({ metadata, ...row }) => ({
			...row,
			[text]:
				row[text] === null
					? null
					: expect.stringMatching(/^First line more text [^\n]{1,105}…$/),
		}));
		if (endpoint !== "tedis/list") compactRows.reverse();
		const compact = { [key]: compactRows, ...page };

		expect((await read({})).structuredContent).toEqual(compact);
		expect((await read({}, "code-execution")).structuredContent).toEqual(
			compact,
		);
		expect((await read({ detail: "full" })).structuredContent).toEqual(payload);
		expect(agent.toolHandler.execute).toHaveBeenLastCalledWith(
			{},
			expect.anything(),
		);
		expect(
			(
				await read(
					{ _fields: [`${key}.${text}`, `${key}.metadata`] },
					"code-execution",
				)
			).structuredContent,
		).toEqual({
			[key]: rows.map((row) => ({ [text]: row[text], metadata: row.metadata })),
		});
	},
);

it("keeps health and output reads compatible with their native schemas", async () => {
	const now = "2026-12-01T00:00:00Z";
	const models = Array.from({ length: 20 }, (_, index) => ({
		id: `garden-model-${index}`,
		label: `Gardening Model ${index}`,
		efforts: ["low", "medium", "high"],
		contextLength: 100_000,
	}));
	const health = {
		reportedAt: now,
		currentRoutingRevision: 3,
		data: [
			{
				reporterId: "garden-runner",
				executor: "supervisor",
				lane: "garden",
				running: true,
				observedAt: now,
				reportedAt: now,
				lastAdmissionAt: null,
				topReason: null,
				ageSeconds: 0,
				staleAfterSeconds: 180,
				stale: false,
				duty: {
					id: "garden-service",
					kind: "service",
					state: "running",
					observedAt: now,
					lastRunAt: now,
					lastExitAt: null,
					lastExitCode: null,
					lastExecutor: null,
					restartsLastHour: 0,
					retryAt: null,
					lastProblem: null,
					machineEvents: {
						observedAt: now,
						windowStartedAt: now,
						counts: {
							watchdog_kill: 0,
							runner_exit: 0,
							supervisor_start: 1,
							supervisor_stop: 0,
							health_report_failed: 0,
							cli_update: 0,
						},
						recent: [],
						pushQueues: [],
					},
					providers: [
						{ id: "garden-ai", name: "Garden AI", connected: true, models },
					],
				},
			},
		],
	};
	const outputId = "11111111-1111-4111-8111-111111111111";
	const revisionId = "22222222-2222-4222-8222-222222222222";
	const output = {
		output: {
			id: outputId,
			organizationId: "garden-org",
			workspaceId: null,
			kind: "video",
			title: "Seedling timelapse",
			status: "active",
			currentRevisionId: revisionId,
			createdByKind: "user",
			createdById: "fictional-gardener",
			createdAt: now,
			updatedAt: now,
		},
		currentRevision: {
			id: revisionId,
			organizationId: "garden-org",
			outputId,
			revision: 1,
			content: {
				kind: "video",
				renderId: "33333333-3333-4333-8333-333333333333",
				mimeType: "video/mp4",
				caption: "Seedlings in the greenhouse",
			},
			note: null,
			producedBy: null,
			accessEnvelope: null,
			createdByKind: "user",
			createdById: "fictional-gardener",
			createdAt: now,
		},
		authoringHomeRun: null,
	};
	const outputSchema = outputsContract.get["~orpc"]
		.outputSchemas![0] as unknown as z.ZodType;
	for (const fixture of [
		{
			toolId: "tedix__list_dispatcher_health",
			endpoint: "dispatcherHealth/list",
			args: {},
			payload: ListDispatcherHealthResultSchema.parse(health),
			schema: zodToStructuredOutputJsonSchema(ListDispatcherHealthResultSchema),
		},
		{
			toolId: "tedix__get_os_output",
			endpoint: "osWorkspaces/outputs/get",
			args: { outputId },
			payload: outputSchema.parse(output),
			schema: zodToStructuredOutputJsonSchema(outputSchema),
		},
	]) {
		const agent = makeAgent({ status: 200, data: fixture.payload });
		agent.toolHandler.buildTextContent = buildTextContent;
		const tool = withReadDetail({
			...makeTool(fixture.toolId, fixture.endpoint),
			outputSchema: fixture.schema,
		});
		const compact = await executeTool(
			agent,
			tool,
			fixture.args,
			primaryOptions,
		);
		const full = await executeTool(
			agent,
			tool,
			{ ...fixture.args, detail: "full" },
			primaryOptions,
		);
		expect(full.structuredContent).toEqual(fixture.payload);
		expect(compact.structuredContent).not.toEqual(fixture.payload);
		if (fixture.endpoint === "dispatcherHealth/list") {
			expect(compact.structuredContent).toMatchObject({
				currentRoutingRevision: 3,
				data: [
					{
						stale: false,
						duty: {
							machineEvents: health.data[0]!.duty.machineEvents,
							providers: [{ id: "garden-ai", connected: true }],
						},
					},
				],
			});
			expect(compact.structuredContent).not.toHaveProperty(
				"data.0.duty.providers.0.models",
			);
			expect(
				ListDispatcherHealthResultSchema.safeParse(compact.structuredContent)
					.success,
			).toBe(true);
		} else {
			expect(compact.structuredContent).toMatchObject({
				output: { id: outputId, currentRevisionId: revisionId },
				currentRevision: {
					outputId,
					revision: 1,
					content: output.currentRevision.content,
				},
				authoringHomeRun: null,
			});
			expect(compact.structuredContent).not.toHaveProperty(
				"currentRevision.accessEnvelope",
			);
		}
	}
});

describe("a website draft preview", () => {
	const signed = "/posts/hello?_preview=signed-secret";
	const call = async (
		requestMeta: Record<string, unknown>,
		data: unknown = {
			success: true,
			data: { url: signed, expiresAt: 1_900_000_000 },
		},
	) => {
		const agent = makeAgent({ status: 200, data });
		Object.assign(agent.env, { CMS: { fetch: vi.fn() } });
		Object.assign(agent, {
			requestMeta,
			callerIdentity: {
				authType: "tedi",
				tediId: "tedi-1",
				organizationId: "org-uuid",
				scopes: [],
			},
		});
		agent.toolHandler.buildTextContent = (result) =>
			JSON.stringify(result.data);
		const tool = {
			...makeTool("cms_demo__content_preview_url"),
			config: {
				transport: "mcp",
				mcpToolName: "content_preview_url",
				mcpServerUrl: "https://builder.tedix.dev/mcp",
				_aggregateCmsSite: "demo",
			},
		} as unknown as AppTool;
		const { _meta, ...visible } = await executeTool(
			agent,
			tool,
			{},
			primaryOptions,
		);
		const { [CMS_DRAFT_PREVIEW_META_KEY]: draftPreview, ...otherMeta } =
			_meta as Record<string, unknown>;
		return { draftPreview, rest: JSON.stringify({ visible, otherMeta }) };
	};
	const asked = {
		"tedix/workspace-viewer": "signed-viewer",
		[CMS_DRAFT_PREVIEW_REQUEST_META_KEY]: "browser",
	};

	it("hands a private chat the signed link beside the result, never in it", async () => {
		const answer = await call(asked);
		expect(answer.draftPreview).toEqual({
			site: "demo",
			url: signed,
			expiresAt: 1_900_000_000,
		});
		expect(answer.rest).not.toContain("signed-secret");

		// Without a signed chat it stays an ordinary, approved result.
		const ordinary = await call({
			[CMS_DRAFT_PREVIEW_REQUEST_META_KEY]: "browser",
		});
		expect(ordinary.draftPreview).toBeUndefined();
		expect(ordinary.rest).toContain("signed-secret");
	});

	it("drops an answer it cannot read instead of passing it on", async () => {
		const answer = await call(asked, {
			preview: "https://example.test/?_preview=signed-secret",
		});
		expect(answer.draftPreview).toBeUndefined();
		expect(answer.rest).not.toContain("signed-secret");
	});
});

describe("Work tools in Code Mode", () => {
	const options = {
		adapterScope: "all",
		resultStrategy: "first_success",
		executionId: "code-execution",
	} as const;

	it("marks a nested oRPC stale-Attempt conflict as non-retryable", async () => {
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
			makeTool("tedix__heartbeat_work_attempt", "workItems/heartbeatAttempt"),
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

	it.each([
		{
			name: "keeps events compact for an unrecognized detail hint",
			args: { detail: "unknown" },
			expected: { events: [{ id: "event-1" }], nextSequence: null },
		},
		{
			name: "selects event fields using explicit array notation",
			args: { _fields: ["events[].payload.summary"] },
			expected: { events: [{ payload: { summary: "Work started" } }] },
		},
	])("$name", async ({ args, expected }) => {
		const agent = makeAgent({
			status: 200,
			data: {
				events: [{ id: "event-1", payload: { summary: "Work started" } }],
				nextSequence: null,
			},
		});
		const tool = makeTool(
			"tedix__list_work_item_events",
			"workItems/listEvents",
		);

		const result = await executeTool(agent, tool, args, options);

		expect(result.structuredContent).toEqual(expected);
	});

	it("shortens descriptions in a compact Work list unless they are selected", async () => {
		const description = "water the plants ".repeat(100).trim();
		const agent = makeAgent({
			status: 200,
			data: { data: [{ id: "item-1", description }], pagination: {} },
		});
		const tool = makeTool("tedix__list_work_items", "workItems/list");
		const read = async (args: Record<string, unknown>) =>
			(await executeTool(agent, tool, args, options)).structuredContent as {
				data: Array<{ description: string; descriptionTruncated?: boolean }>;
			};

		const [short] = (await read({})).data;
		expect(short!.description.length).toBeLessThanOrEqual(160);
		expect(short!.descriptionTruncated).toBe(true);
		expect((await read({ _fields: ["data.description"] })).data).toEqual([
			{ description },
		]);
		expect((await read({ detail: "full" })).data[0]!.description).toBe(
			description,
		);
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
				...makeTool("tedix__choose_work_tool", "agentTurnTriage/chooseTool"),
				schemaSource: "orpc",
				outputSchema: schemaCurrent
					? zodToStructuredOutputJsonSchema(ChooseWorkToolResultSchema)
					: outputSchema,
			};

			const result = await executeTool(agent, tool, {}, options);

			expect(result.structuredContent).toEqual(
				schemaCurrent ? returned : decision,
			);
		},
	);

	it("reports a response from a newer Work RPC against a stale schema without redispatching", async () => {
		const agent = makeAgent({
			status: 200,
			data: { data: [{ cancelledItemCount: 1 }], nextCursor: null },
		});
		const tool: AppTool = {
			...makeTool("tedix__list_work_cases", "workItems/listCases"),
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
		expect(trackMcpEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				success: false,
				errorCode: "OUTPUT_SCHEMA_MISMATCH",
			}),
		);
	});
});

it("shapes the secret-egress denial as a non-retryable tool error", async () => {
	const agent = {
		...makeAgent({ status: 200, data: {} }),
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
		_meta: {
			"tedix/error": {
				code: "SECRET_EGRESS_DENIED",
				status: 403,
				retryable: false,
			},
		},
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
		...makeTool("sample_reports__fetch_report"),
		writeCapability: "read" as const,
		config: {
			transport: "rpc",
			endpoint: "reports/fetch",
			_multiOrgOrganizationId: "org-2",
		},
	};
	await executeTool(agent, tool, {}, primaryOptions);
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
			primaryOptions,
		);
		expect(result.isError).not.toBe(true);
		expect(apiFetch).toHaveBeenCalledTimes(1);
		expect(providerFetch).toHaveBeenCalledTimes(1);
	} finally {
		vi.unstubAllGlobals();
	}
	vi.mocked(agent.toolHandler.execute).mockClear();
	for (const denied of [
		{ ...tool, config: { ...tool.config, _multiOrgOrganizationId: "other" } },
		{ ...tool, toolId: "samplex__fetch_report" },
		{ ...tool, toolId: "unscoped" },
	]) {
		await expect(
			executeTool(agent, denied, {}, primaryOptions),
		).rejects.toThrow("outside the selected organizations");
	}
	expect(agent.toolHandler.execute).not.toHaveBeenCalled();
});

it("rejects classified provider dispatch from Connect before any upstream call", async () => {
	const tool = {
		...makeTool("provider__create_payment"),
		writeCapability: "read" as const,
	};
	const normal = makeAgent({ status: 200, data: { ok: true } });
	await executeTool(normal, tool, {}, primaryOptions);
	expect(normal.toolHandler.execute).toHaveBeenCalledTimes(1);
	const plugin = {
		...makeAgent({ status: 200, data: {} }),
		connectionAppSlug: "connect",
	};
	await expect(executeTool(plugin, tool, {}, primaryOptions)).rejects.toThrow(
		"unavailable through this connection",
	);
	expect(plugin.toolHandler.execute).not.toHaveBeenCalled();
});

it("loads the comments reader for a shard-backed Code Mode write", async () => {
	const writer = {
		...makeTool("tedix__add_work_item_comment", "workItems/addComment"),
		writeCapability: "write" as const,
		meta: {
			"com.tedix/policy": {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
		},
		annotations: { readOnlyHint: false, destructiveHint: false },
		inputSchema: {
			type: "object" as const,
			properties: { id: { type: "string" }, body: { type: "string" } },
		},
	};
	const reader = {
		...makeTool("tedix__list_work_item_comments", "workItems/listComments"),
		annotations: { readOnlyHint: true },
	};
	const tools = [writer, reader];
	const base = makeAgent({ status: 200, data: {} });
	Object.assign(base.apiClient, {
		mcpGovernance: {
			resolveAgentTransportPolicy: agentTransportPolicyStub({
				organizationId: "org-uuid",
			}),
		},
	});
	const agent = {
		...base,
		callerIdentity: {
			authType: "tedi" as const,
			tediId: "worker-1",
			scopes: ["mcp:work.read", "mcp:work.write"],
		},
		loadedTools: new Map(
			tools.map((tool) => [
				tool.toolId,
				{ ...tool, config: { ...tool.config, _discoveryShard: true } },
			]),
		),
		loadDiscoveryTool: vi.fn(async (row: AppTool) =>
			tools.find((tool) => tool.toolId === row.toolId)!,
		),
	};
	const comment = {
		id: "comment-1",
		workItemId: "work-1",
		authorType: "tedi",
		authorId: "worker-1",
		body: "Checked the source.",
	};
	vi.mocked(agent.toolHandler.execute)
		.mockResolvedValueOnce({ status: 200, data: comment })
		.mockResolvedValueOnce({ status: 200, data: { comments: [comment] } });
	const refs = createExecutionRefs();
	const groups = buildNamespaceGroups(agent, undefined, refs);
	await groups.get("work")!.fns.add_work_item_comment!({
		id: comment.workItemId,
		body: comment.body,
	});
	expect(refs.toolReceipts).toMatchObject([
		{
			operation: "work.add_work_item_comment",
			actionReceipt: {
				verified: true,
				state: "comment present",
				actor: "tedi:worker-1",
			},
		},
	]);
	expect(
		agent.loadDiscoveryTool.mock.calls.map(([tool]) => tool.toolId),
	).toEqual([writer.toolId, reader.toolId]);
});

it("does not dispatch an action read-back without the reader's messaging scope", async () => {
	const writer: AppTool = {
		...makeTool("record_support_review", "support/review"),
		annotations: { readOnlyHint: false },
	};
	const reader: AppTool = {
		...makeTool("get_work_interaction", "workInteractions/get"),
		id: "reader",
		annotations: { readOnlyHint: true },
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
			scopes: ["mcp:work.write"],
		},
		appMetadata: {
			mcpConfig: { codeModeNamespaces: { workInteractions: "inbox" } },
		} as unknown as ServerContext["appMetadata"],
	};
	const result = await executeTool(
		agent,
		writer,
		{ summary: "Daily review" },
		primaryOptions,
	);
	expect(result.structuredContent).toMatchObject({
		actionReceipt: { verified: false },
	});
	expect(agent.toolHandler.execute).toHaveBeenCalledTimes(1);
});
