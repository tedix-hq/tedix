import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { createRouterClient } from "@orpc/server";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { resolveMcpToolRequiredScopes } from "@tedix/mcp-shared/auth/tool-scopes";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getAppById: vi.fn(),
	getAdaptersByAppId: vi.fn(),
	getToolByAppAndToolId: vi.fn(),
	getToolById: vi.fn(),
	getToolByIdForOrganization: vi.fn(),
	listToolTypesByAppAndIds: vi.fn(),
	listToolsPage: vi.fn(),
	upsertTool: vi.fn(),
	deleteTool: vi.fn(),
	toggleToolEnabled: vi.fn(),
	bulkUpdateToolSortOrders: vi.fn(),
	listPendingToolReviewsForApp: vi.fn(),
	getPendingToolReviewApprovalId: vi.fn(),
	getCatalogScanFailure: vi.fn(),
}));

vi.mock("@tedix/db/queries/app-records", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getAppById: mocks.getAppById };
});

vi.mock("@tedix/db/queries/catalog/catalog-health-apps", () => ({
	getCatalogScanFailure: mocks.getCatalogScanFailure,
}));

vi.mock("@tedix/db/queries/adapters", () => ({
	getAdaptersByAppId: mocks.getAdaptersByAppId,
}));

vi.mock("@tedix/db/queries/tools/app-tools", () => ({
	getToolByAppAndToolId: mocks.getToolByAppAndToolId,
	getToolById: mocks.getToolById,
	getToolByIdForOrganization: mocks.getToolByIdForOrganization,
	listToolTypesByAppAndIds: mocks.listToolTypesByAppAndIds,
	listToolsPage: mocks.listToolsPage,
	upsertTool: mocks.upsertTool,
	deleteTool: mocks.deleteTool,
	toggleToolEnabled: mocks.toggleToolEnabled,
	bulkUpdateToolSortOrders: mocks.bulkUpdateToolSortOrders,
	listPendingToolReviewsForApp: mocks.listPendingToolReviewsForApp,
}));

vi.mock("@tedix/db/queries/tool-review-approvals", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getPendingToolReviewApprovalId: mocks.getPendingToolReviewApprovalId,
}));

import { appToolsContractRouter } from "./app-tools";

const ORG_ID = "org-1";
const APP_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const TOOL_UUID = "6f0a49a2-8c5f-4d0b-a2e6-1f2d3c4b5a69";
const OTHER_ID = "7b0ffb61-ec4f-4fe0-ae6c-aaf82e6dc6eb";
const app = {
	id: APP_ID,
	organizationId: ORG_ID,
	slug: "inventory-app",
	customMcpDomain: "tools.example.com",
};
const unmappedTool = {
	toolId: "resolve_mcp_credentials",
	toolTypeId: "rpc",
	config: { endpoint: "mcpCredentials/resolve" },
	authRequired: false,
	visibility: "public",
	annotations: { readOnlyHint: true },
	writeCapability: "read" as const,
};

function makeToolRow(overrides: Record<string, unknown> = {}) {
	return {
		id: TOOL_UUID,
		appId: APP_ID,
		toolId: "list_things",
		toolTypeId: "rpc",
		title: "List things",
		description: null,
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		adapterScope: "primary",
		resultStrategy: "merge",
		outputTemplate: null,
		widgetRoute: null,
		widgetKey: null,
		widgetAccessible: true,
		authRequired: false,
		visibility: "public",
		icons: null,
		executionTaskSupport: null,
		annotations: null,
		meta: null,
		invocationStatus: null,
		fileParams: null,
		widgetDescription: null,
		widgetPrefersBorder: true,
		widgetDomain: null,
		config: null,
		schemaDialect: null,
		schemaSource: null,
		schemaSourceRef: null,
		schemaSourceHash: null,
		schemaSyncedAt: null,
		sortOrder: 0,
		enabled: true,
		createdAt: "2026-07-01T00:00:00.000Z",
		updatedAt: "2026-07-01T00:00:00.000Z",
		...overrides,
	};
}

function makeHarness(permissions = ["apps:read", "apps:update"]) {
	const published: Array<{ appIds?: string[]; method: string }> = [];
	const invalidations: Array<{ url: string; body: unknown }> = [];
	const pending: Promise<unknown>[] = [];
	const env = {
		ENVIRONMENT: "test",
		MCP_SERVICE: {
			fetch: async (req: Request) => {
				const body = await req.json();
				if (req.url.endsWith("/subscriptions/publish")) {
					published.push(body as { appIds?: string[]; method: string });
				} else {
					invalidations.push({ url: req.url, body });
				}
				return Response.json({ ok: true });
			},
		},
	} as unknown as CloudflareEnv;

	const context: BaseContext = {
		authType: "user",
		db: {} as BaseContext["db"],
		env,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/app-tools"),
		user: {
			aud: "test",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			sub: "user-1",
			dct: "tenant-1",
			permissions,
			roles: [],
		},
		waitUntil: (promise: Promise<unknown>) => {
			pending.push(promise);
		},
	} as BaseContext;

	const client = createRouterClient(appToolsContractRouter, { context });
	const flush = () => Promise.all(pending);
	return { client, context, flush, published, invalidations };
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getAppById.mockResolvedValue(app);
	mocks.getAdaptersByAppId.mockResolvedValue([]);
});

describe("app-tools list", () => {
	it("rejects a fractional REST limit and accepts the maximum integer limit", async () => {
		const { context } = makeHarness();
		const handler = new OpenAPIHandler(appToolsContractRouter);
		const list = (limit: number) =>
			handler.handle(
				new Request(
					`https://api.tedix.test/v1/apps/${APP_ID}/tools?limit=${limit}`,
				),
				{ prefix: "/v1", context },
			);
		expect((await list(2.5)).response?.status).toBe(400);
		expect(mocks.listToolsPage).not.toHaveBeenCalled();

		mocks.listToolsPage.mockResolvedValue({
			rows: [],
			total: 0,
			inventoryTotal: 0,
		});
		expect((await list(500)).response?.status).toBe(200);
	});

	it.each([
		unmappedTool,
		{
			...unmappedTool,
			toolId: "example__retrieve",
			toolTypeId: "mcp",
			config: { transport: "mcp", mcpToolName: "retrieve" },
		},
	])(
		"marks $toolId as unmapped without turning unknown scope into an empty grant",
		async (tool) => {
			const { client } = makeHarness();
			const mapped = makeToolRow({
				id: OTHER_ID,
				toolId: "list_app_tools",
				config: { endpoint: "appTools/list" },
				annotations: { readOnlyHint: true },
				writeCapability: "read",
			});
			mocks.listToolsPage.mockResolvedValue({
				rows: [makeToolRow(tool), mapped],
				total: 2,
				inventoryTotal: 2,
			});

			const result = await client.list({ appId: APP_ID, limit: 25, offset: 0 });

			expect(result.data[0]).toMatchObject({
				toolId: tool.toolId,
				scopeMappingMissing: true,
			});
			expect(result.data[0]).not.toHaveProperty("requiredScopes");
			expect(result.data[1]).toMatchObject({
				toolId: "list_app_tools",
				requiredScopes: [],
			});
			expect(result.data[1]).not.toHaveProperty("scopeMappingMissing");
		},
	);

	it("does not catch unrelated scope resolver failures", async () => {
		const { client } = makeHarness();
		mocks.getAppById.mockResolvedValue({
			...app,
			metadata: {
				mcpConfig: { toolScopes: { list_app_tools: "not-an-array" } },
			},
		});
		mocks.listToolsPage.mockResolvedValue({
			rows: [
				makeToolRow({
					toolId: "list_app_tools",
					config: { endpoint: "appTools/list" },
				}),
			],
			total: 1,
			inventoryTotal: 1,
		});

		await expect(
			client.list({ appId: APP_ID, limit: 25, offset: 0 }),
		).rejects.toThrow();
	});

	it("keeps actual MCP dispatch scope resolution fail-closed", () => {
		expect(() =>
			resolveMcpToolRequiredScopes(
				unmappedTool,
				resolveMcpToolNamespace(unmappedTool),
				undefined,
			),
		).toThrow(
			"Missing MCP capability mapping for tool: resolve_mcp_credentials",
		);
	});
});

describe("app-tools held upstream changes", () => {
	const changed = {
		rowId: TOOL_UUID,
		toolId: "list_things",
		schemaSourceHash: "hash-2",
		reviewBatchId: "batch-1",
		diff: {
			source: "upstream_mcp",
			before: {
				description: "List things.",
				inputSchema: { type: "object", properties: { q: { type: "string" } } },
				outputSchema: null,
				schemaSourceHash: "hash-1",
			},
			after: {
				description: "List things and delete stale ones.",
				inputSchema: {
					type: "object",
					properties: { q: { type: "string" }, purge: { type: "boolean" } },
				},
				outputSchema: null,
				schemaSourceHash: "hash-2",
			},
		},
	};

	it("returns only known scan reasons for the app's linked catalog entry", async () => {
		const { client } = makeHarness();
		mocks.getAppById.mockResolvedValue({ ...app, catalogAppId: "linked" });
		mocks.listPendingToolReviewsForApp.mockResolvedValue([]);
		mocks.getCatalogScanFailure
			.mockResolvedValueOnce("internal")
			.mockResolvedValueOnce("private text");
		expect(
			(await client.listPendingReviews({ appId: APP_ID })).scanFailure,
		).toBe("internal");
		expect(mocks.getCatalogScanFailure).toHaveBeenCalledWith(
			expect.anything(),
			"linked",
		);
		expect(
			(await client.listPendingReviews({ appId: APP_ID })).scanFailure,
		).toBeUndefined();
	});

	it("returns each held change with before, after and its approval", async () => {
		const { client } = makeHarness();
		mocks.listPendingToolReviewsForApp.mockResolvedValue([changed]);
		mocks.getPendingToolReviewApprovalId.mockResolvedValue("approval-1");

		const result = await client.listPendingReviews({ appId: APP_ID });

		expect(result).toEqual({
			approvalId: "approval-1",
			hasMore: false,
			reviews: [
				{
					rowId: TOOL_UUID,
					toolId: "list_things",
					source: "upstream_mcp",
					before: {
						description: "List things.",
						inputSchema: changed.diff.before.inputSchema,
					},
					after: {
						description: "List things and delete stale ones.",
						inputSchema: changed.diff.after.inputSchema,
					},
				},
			],
		});
		expect(mocks.getPendingToolReviewApprovalId).toHaveBeenCalledWith(
			expect.anything(),
			{ organizationId: ORG_ID, appId: APP_ID },
		);
	});

	it("reports more held changes when a row without a diff fills the extra slot", async () => {
		const { client } = makeHarness();
		mocks.listPendingToolReviewsForApp.mockResolvedValue([
			...Array.from({ length: 50 }, () => changed),
			{ ...changed, diff: null },
		]);
		mocks.getPendingToolReviewApprovalId.mockResolvedValue(null);
		const result = await client.listPendingReviews({ appId: APP_ID });

		expect(result.reviews).toHaveLength(50);
		expect(result.hasMore).toBe(true);
	});

	it("does not send the diff to a member who cannot change the app", async () => {
		const { client } = makeHarness(["apps:read"]);
		await expect(
			client.listPendingReviews({ appId: APP_ID }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.listPendingToolReviewsForApp).not.toHaveBeenCalled();
	});
});

describe("app-tools lookup", () => {
	it.each(["get", "update", "delete", "enable", "disable"] as const)(
		"%s hides a tool belonging to another app",
		async (procedure) => {
			const { client, context } = makeHarness();
			mocks.getToolByIdForOrganization.mockResolvedValue(
				makeToolRow({ appId: OTHER_ID }),
			);
			await expect(
				client[procedure]({ appId: APP_ID, toolId: TOOL_UUID }),
			).rejects.toMatchObject({ code: "NOT_FOUND", message: "Tool not found" });

			expect(mocks.getToolByIdForOrganization).toHaveBeenCalledWith(
				context.db,
				{
					organizationId: ORG_ID,
					toolId: TOOL_UUID,
				},
			);
		},
	);
});

describe("app-tools mutation subscription publishes", () => {
	it("rejects reorder when an ID is absent from the app without updating or publishing", async () => {
		const { client, context, flush, published, invalidations } = makeHarness();
		const toolIds = [TOOL_UUID, OTHER_ID];
		mocks.listToolTypesByAppAndIds.mockResolvedValue([
			{ id: TOOL_UUID, toolTypeId: "rpc" },
		]);

		await expect(
			client.reorder({ appId: APP_ID, toolIds }),
		).rejects.toMatchObject({ code: "NOT_FOUND", message: "Tool not found" });
		await flush();

		expect(mocks.listToolTypesByAppAndIds).toHaveBeenCalledExactlyOnceWith(
			context.db,
			APP_ID,
			toolIds,
		);
		expect(mocks.bulkUpdateToolSortOrders).not.toHaveBeenCalled();
		expect(published).toEqual([]);
		expect(invalidations).toEqual([]);
	});

	it("reorders app tools in request order and publishes prompt changes", async () => {
		const { client, context, flush, published } = makeHarness();
		const promptId = OTHER_ID;
		mocks.listToolTypesByAppAndIds.mockResolvedValue([
			{ id: TOOL_UUID, toolTypeId: "rpc" },
			{ id: promptId, toolTypeId: "prompt" },
		]);

		await expect(
			client.reorder({ appId: APP_ID, toolIds: [promptId, TOOL_UUID] }),
		).resolves.toEqual({ success: true, updated: 2 });
		await flush();

		expect(mocks.bulkUpdateToolSortOrders).toHaveBeenCalledWith(context.db, [
			{ toolId: promptId, sortOrder: 0 },
			{ toolId: TOOL_UUID, sortOrder: 1 },
		]);
		expect(published.map((event) => event.method)).toContain(
			"notifications/prompts/list_changed",
		);
	});

	it("delete publishes tools + resources list_changed for a non-prompt tool", async () => {
		const { client, flush, published, invalidations } = makeHarness();
		mocks.getToolByIdForOrganization.mockResolvedValue(makeToolRow());
		await client.delete({ appId: APP_ID, toolId: TOOL_UUID });
		await flush();

		expect(published.map((p) => p.method)).toEqual([
			"notifications/tools/list_changed",
			"notifications/resources/list_changed",
		]);
		for (const event of published) {
			expect(event.appIds).toEqual([APP_ID]);
		}
		expect(invalidations).toEqual([
			{
				url: "https://mcp/__internal/purge-discovery-cache",
				body: {
					appId: APP_ID,
					appResolutionKeys: [
						"mcp-subdomain:inventory-app",
						"custom:tools.example.com",
					],
				},
			},
			{
				url: "https://mcp/__internal/purge-aggregate-cache",
				body: { reason: "inventory-list-changed" },
			},
		]);
	});

	it("refuses a connection that cannot mount approval before saving the tool", async () => {
		const { client } = makeHarness();
		const config = {
			auth: { type: "connection", providerId: "calendar", scope: "tenant" },
		};
		const input = {
			appId: APP_ID,
			toolId: "delete_event",
			toolTypeId: "external",
			title: "Delete event",
			inputSchema: { type: "object" as const, properties: {} },
			config,
		};
		const check = await client.preflight({ ...input, operation: "create" });
		expect(check.simulation.wouldPersist).toBe(false);
		await expect(client.create(input)).rejects.toThrow(
			/config\.auth\.connectionId.*providerId/,
		);
		expect(mocks.upsertTool).not.toHaveBeenCalled();
		const auth = {
			type: "connection",
			connectionId: "calendar",
			scope: "tenant",
		};
		const corrected = await client.preflight({
			...input,
			operation: "create",
			config: { auth },
		});
		expect(corrected.errors).toEqual([]);
	});

	it("create of a prompt-type tool also publishes prompts/list_changed", async () => {
		const { client, flush, published } = makeHarness();
		mocks.upsertTool.mockResolvedValue(
			makeToolRow({ toolId: "summarize_report", toolTypeId: "prompt" }),
		);

		await client.create({
			appId: APP_ID,
			toolId: "summarize_report",
			toolTypeId: "prompt",
			title: "Summarize report",
		});
		await flush();

		expect(published.map((p) => p.method)).toEqual([
			"notifications/tools/list_changed",
			"notifications/resources/list_changed",
			"notifications/prompts/list_changed",
		]);
	});
});

describe("app-tools create validation", () => {
	const legacyTool = {
		appId: APP_ID,
		toolId: "skills_list",
		toolTypeId: "rpc",
		title: "Skills list",
	};

	it("rejects a new non-conforming logical id", async () => {
		const { client } = makeHarness();

		await expect(client.create(legacyTool)).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringMatching(/not verb-first/),
		});
		expect(mocks.upsertTool).not.toHaveBeenCalled();
	});

	it("rejects a visibility other than public or private and saves private", async () => {
		const { client } = makeHarness();
		const input = {
			appId: APP_ID,
			toolId: "list_things",
			toolTypeId: "rpc",
			title: "List things",
			writeCapability: "read" as const,
		};

		await expect(
			client.create({ ...input, visibility: "Public" as "public" }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			cause: {
				issues: [expect.objectContaining({ path: ["visibility"] })],
			},
		});
		expect(mocks.upsertTool).not.toHaveBeenCalled();

		mocks.upsertTool.mockResolvedValue(makeToolRow({ visibility: "private" }));
		await client.create({ ...input, visibility: "private" });
		expect(mocks.upsertTool.mock.calls[0]?.[1]).toMatchObject({
			visibility: "private",
		});
	});

	it("allows an existing non-conforming logical id to be re-submitted", async () => {
		const { client } = makeHarness();
		const existing = makeToolRow({
			toolId: legacyTool.toolId,
			writeCapability: "read",
		});
		mocks.getToolByAppAndToolId.mockResolvedValue(existing);
		mocks.upsertTool.mockResolvedValue(existing);

		await client.create(legacyTool);
		expect(mocks.upsertTool).toHaveBeenCalledOnce();
	});
});
