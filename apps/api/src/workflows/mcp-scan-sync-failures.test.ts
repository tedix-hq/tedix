import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class NonRetryableError extends Error {},
}));

const mocks = vi.hoisted(() => ({
	apps: vi.fn(),
	installedApps: vi.fn(),
	catalogToolSync: vi.fn(),
	catalogSyncLog: vi.fn(),
	catalogPolicy: vi.fn(),
	r2Files: vi.fn(),
	r2Batch: vi.fn(),
	baseApps: vi.fn(),
	backlog: vi.fn(),
	complete: vi.fn(),
	sync: vi.fn(),
	review: vi.fn(),
	resolveDrift: vi.fn(),
	inventoryEvents: vi.fn(),
	purge: vi.fn(),
	listChanged: vi.fn(),
	refresh: vi.fn(),
	scanApp: vi.fn(),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/apps", () => ({
	listBaseAppsForCatalogApp: mocks.baseApps,
}));
vi.mock("@tedix/db/queries/catalog/catalog-scan-backlog", () => ({
	getCatalogAppsNeedingScan: mocks.apps,
	getCatalogScanBacklogSummary: mocks.backlog,
}));
vi.mock("@tedix/db/queries/catalog/catalog-health-apps", () => ({
	listInstalledMcpCatalogApps: mocks.installedApps,
	updateCatalogAppHealthMetrics: vi.fn(),
}));
vi.mock("@tedix/db/queries/catalog/scheduled-maintenance", () => ({
	getCatalogSnapshotStats: async () => ({
		total: 2,
		mcpCount: 2,
		enabledCount: 2,
	}),
}));
vi.mock("@tedix/db/queries/catalog/sync-logs", () => ({
	disableOrphanedCatalogApps: async () => 0,
	updateAppCatalogSyncLog: mocks.catalogSyncLog,
}));
vi.mock("@tedix/db/queries/control-plane/system-policy", () => ({
	getActiveSystemPolicyDefinition: mocks.catalogPolicy,
}));
vi.mock("@tedix/db/queries/catalog/health-history", () => ({
	insertCatalogHealthHistory: vi.fn(),
}));
vi.mock("@tedix/db/queries/catalog/catalog-tool-sync", () => ({
	syncCatalogMcpTools: mocks.catalogToolSync,
}));
vi.mock("@tedix/db/queries/catalog/drift-reports", () => ({
	resolveDriftReport: mocks.resolveDrift,
	saveDriftReport: vi.fn(),
}));
vi.mock("@tedix/db/queries/catalog/sync-tools-to-app", () => ({
	syncCatalogToolsToApp: mocks.sync,
}));
vi.mock("@tedix/db/queries/catalog/vendor-shadow-refresh", () => ({
	refreshCatalogShadowedVariantsForApps: mocks.refresh,
	refreshCatalogShadowedVariantChunk: async () => ({ nextAfterId: null }),
}));
vi.mock("@tedix/db/queries/workflow-runs", () => ({
	createWorkflowRunRecord: async () => ({ id: "run" }),
	completeWorkflowRunRecord: mocks.complete,
}));
vi.mock("@tedix/db/vector/catalog", () => ({
	getOrCreateCatalogVectorClient: vi.fn(),
}));
vi.mock("@tedix/db/queries/mcp-subscription-targets", () => ({
	listMcpInventoryApps: async (_db: unknown, ids: string[]) =>
		ids.map((id) => ({
			id,
			slug: id,
			primaryDomain: null,
			customMcpDomain: null,
		})),
}));
vi.mock("../lib/mcp-subscriptions", () => ({
	publishMcpCatalogInventoryEvents: mocks.inventoryEvents,
	purgeMcpAggregateCache: mocks.purge,
	publishMcpListChangedEvents: mocks.listChanged,
}));
vi.mock("../services/tool-review-approvals", () => ({
	ensurePendingToolReviewApprovals: mocks.review,
}));
vi.mock("./mcp-scan-app", () => ({ scanApp: mocks.scanApp }));
vi.mock("./catalog-sync-files", async (importOriginal) => ({
	...(await importOriginal<typeof import("./catalog-sync-files")>()),
	listR2Files: mocks.r2Files,
	processAndCheckpointR2FileBatch: mocks.r2Batch,
	processAndSyncUploadData: async () => ({
		source: "claude",
		appsCount: 2,
		inserted: 0,
		updated: 0,
		failed: 0,
		errors: [],
		sourceAppIds: [],
	}),
	isCatalogSyncDeployReset: () => false,
}));
vi.mock("./catalog-sync-search", () => ({
	reconcileSearch: async () => ({ complete: true }),
}));
import { CatalogSyncWorkflow } from "./catalog-sync-workflow";
import { McpScanWorkflow } from "./mcp-scan-workflow";

const workflowStep = {
	do: async (_name: string, ...args: unknown[]) => {
		const callback = args.at(-1) as () => Promise<unknown>;
		return callback();
	},
} as never;

async function run() {
	const workflow = new McpScanWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	return workflow.run(
		{ instanceId: "workflow", payload: {} } as never,
		workflowStep,
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.scanApp.mockResolvedValue({
		status: "healthy",
		checkedAt: "2026-11-18T00:00:00.000Z",
		tools: [],
	});
	mocks.apps.mockResolvedValue([
		{
			id: "catalog",
			name: "Fictional",
			toolSource: "upstream_mcp",
			mcpEndpointNormalized: "https://fictional.example/mcp",
		},
	]);
	mocks.baseApps.mockResolvedValue([
		{ id: "base", name: "Fictional", organizationId: "org", metadata: {} },
		{ id: "other-base", name: "Other", organizationId: "org", metadata: {} },
	]);
	mocks.backlog.mockResolvedValue({ dueNow: 0 });
	mocks.catalogToolSync.mockResolvedValue({
		drifts: [],
		added: 0,
		removed: 0,
		updated: 0,
	});
	mocks.sync.mockResolvedValue({ errors: [] });
	mocks.listChanged.mockResolvedValue(undefined);
	mocks.refresh.mockResolvedValue({ flagged: 1, cleared: 0 });
});

it("records live catalog and installed schema changes, leaving manifest-only tools alone", async () => {
	const [app] = await mocks.apps();
	mocks.installedApps.mockResolvedValue([
		app,
		{ ...app, id: "blocked-catalog", name: "Blocked provider" },
	]);
	const outputSchema = {
		type: "object",
		additionalProperties: false,
		properties: { maxCreditsReached: { type: "boolean" } },
	};
	const tools = [{ name: "search_pages", outputSchema }];
	mocks.scanApp.mockImplementation(async (_env, target) => ({
		status: target.id === app.id ? "healthy" : "blocked",
		checkedAt: "2026-11-18T00:00:00.000Z",
		tools,
	}));
	mocks.catalogToolSync.mockResolvedValueOnce({
		drifts: [
			{ toolName: "search_pages", driftType: "schema_changed" },
			{ toolName: "list_docs", driftType: "description_changed" },
		],
		added: 0,
		removed: 0,
		updated: 2,
	});
	mocks.sync.mockResolvedValueOnce({
		errors: [],
		results: [
			{ toolName: "search_pages", action: "updated", schemaChanged: true },
			{ toolName: "find_pages", action: "updated", schemaChanged: true },
			{ toolName: "list_docs", action: "updated" },
		],
	});
	const workflow = new CatalogSyncWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	const result = await workflow.run(
		{ payload: { syncType: "upload", data: {}, syncLogId: "sync" } } as never,
		workflowStep,
	);
	expect(result.success).toBe(true);
	expect(mocks.catalogToolSync).toHaveBeenCalledExactlyOnceWith(
		{},
		app.id,
		tools,
	);
	expect(mocks.sync).toHaveBeenCalledTimes(2);
	expect(mocks.catalogSyncLog).toHaveBeenLastCalledWith(
		{},
		"sync",
		expect.objectContaining({
			details: expect.objectContaining({
				mcpSchemaRefresh: {
					appsScanned: 2,
					appsNotRefreshed: 1,
					changes: [
						{
							catalogAppId: app.id,
							name: app.name,
							toolNames: ["find_pages", "search_pages"],
						},
					],
					omittedToolChanges: 0,
				},
			}),
		}),
	);
});

it("replays the catalog policy and progress checkpoints and syncs both punctuation-variant R2 paths", async () => {
	const files = [
		"registry/a/b/registry_servers.json",
		"registry/a_b/registry_servers.json",
	];
	mocks.catalogPolicy.mockResolvedValueOnce({
		catalogPolicy: {
			version: 1,
			frequentProviderSlugs: [],
			sources: [
				{
					source: "claude",
					adapter: "claude-registry",
					endpoint: "https://registry.example",
					r2Prefix: "registry",
				},
			],
		},
	});
	mocks.catalogPolicy.mockRejectedValue(
		new Error("Policy unavailable on replay"),
	);
	mocks.r2Files.mockResolvedValue(files);
	mocks.r2Batch.mockImplementation(async (_env, _db, _logId, filePath) => ({
		filename: filePath,
		source: "claude",
		appsCount: 26,
		workItemsCount: 26,
		inserted: 1,
		updated: 0,
		failed: 0,
		errors: [],
		sourceAppIds: [],
	}));
	mocks.installedApps.mockResolvedValue([]);

	const completedSteps = new Map<string, unknown>();
	const step = {
		do: async (name: string, ...args: unknown[]) => {
			if (!completedSteps.has(name)) {
				const callback = args.at(-1) as () => Promise<unknown>;
				completedSteps.set(name, await callback());
			}
			return completedSteps.get(name);
		},
	} as never;
	const workflow = new CatalogSyncWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	const event = {
		payload: { syncType: "r2", r2Path: "registry", syncLogId: "sync" },
	} as never;
	const result = await workflow.run(event, step);
	expect(result).toMatchObject({
		success: true,
		appsDiscovered: 52,
		appsInserted: 4,
		filesProcessed: files,
	});
	expect(await workflow.run(event, step)).toEqual(result);
	expect(mocks.catalogPolicy).toHaveBeenCalledTimes(1);
	expect(mocks.catalogSyncLog).toHaveBeenCalledTimes(3);
});

describe("MCP scan sync failures", () => {
	it("creates reviews for valid changes before recording a failed scan with policy errors", async () => {
		mocks.sync.mockResolvedValueOnce({
			errors: ["Tool publish_page has invalid policy"],
		});
		const result = await run();
		expect(mocks.sync).toHaveBeenCalledTimes(2);
		expect(mocks.review).toHaveBeenCalledWith(
			{},
			{ appId: "base", appName: "Fictional", organizationId: "org" },
		);
		expect(mocks.review).toHaveBeenCalledWith(
			{},
			{ appId: "other-base", appName: "Other", organizationId: "org" },
		);
		expect(result).toMatchObject({
			success: false,
			errors: 1,
			shadowedVariants: { flagged: 1, cleared: 0 },
		});
		expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith({}, ["catalog"]);
		// Only the upstream inventory check resolves drift; failed materialization must not.
		expect(mocks.resolveDrift).toHaveBeenCalledTimes(1);
		// A tool sync failure must not skip the rest of the app's inventory sync.
		expect(mocks.inventoryEvents).toHaveBeenCalledTimes(1);
	});

	it("keeps the refresh warning searchable and captures the redacted database cause", async () => {
		const cause = Object.assign(new Error("internal error: private payload"), {
			code: "XX000",
		});
		mocks.refresh.mockRejectedValueOnce(
			new Error("Database batch failed", { cause }),
		);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await run()).toMatchObject({
				success: true,
				shadowedVariants: null,
			});
			expect(warn).toHaveBeenCalledWith(
				"[MCP Scan] Shadowed-variant refresh failed (non-fatal)",
				expect.objectContaining({
					exception: expect.objectContaining({
						causeChain: [expect.objectContaining({ sqlState: "XX000" })],
					}),
				}),
			);
			expect(JSON.stringify(warn.mock.calls)).not.toContain("private payload");
		} finally {
			warn.mockRestore();
		}
	});
});
