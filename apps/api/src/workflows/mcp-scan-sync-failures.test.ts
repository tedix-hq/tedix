import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class NonRetryableError extends Error {},
}));

const mocks = vi.hoisted(() => ({
	installedApps: vi.fn(),
	recordFailure: vi.fn(),
	health: vi.fn(),
	catalogToolSync: vi.fn(),
	catalogSyncLog: vi.fn(),
	catalogPolicy: vi.fn(),
	r2Files: vi.fn(),
	r2Batch: vi.fn(),
	sync: vi.fn(),
	review: vi.fn(),
	resolveDrift: vi.fn(),
	inventoryEvents: vi.fn(),
	refresh: vi.fn(),
	scanApp: vi.fn(),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/apps", () => ({
	listBaseAppsForCatalogApp: async () => baseApps,
}));
vi.mock("@tedix/db/queries/catalog/catalog-scan-backlog", () => ({
	getCatalogAppsNeedingScan: async () => [app],
	getCatalogScanBacklogSummary: async () => ({ dueNow: 0 }),
}));
vi.mock("@tedix/db/queries/catalog/catalog-health-apps", () => ({
	listInstalledMcpCatalogApps: mocks.installedApps,
	updateCatalogAppHealthMetrics: mocks.health,
	recordCatalogScanFailure: mocks.recordFailure,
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
	completeWorkflowRunRecord: vi.fn(),
}));
vi.mock("@tedix/db/vector/catalog", () => ({
	getOrCreateCatalogVectorClient: vi.fn(),
}));
vi.mock("@tedix/db/queries/mcp-subscription-targets", () => ({
	listMcpInventoryApps: async () => [],
}));
vi.mock("../lib/mcp-subscription-events", () => ({
	publishMcpCatalogInventoryEvents: mocks.inventoryEvents,
}));
vi.mock("../lib/mcp-cache-invalidation", () => ({
	purgeMcpAggregateCache: vi.fn(),
}));
vi.mock("../services/tool-review-approvals", () => ({
	ensurePendingToolReviewApprovals: mocks.review,
}));
vi.mock("./mcp-scan-app", () => ({ scanApp: mocks.scanApp }));
vi.mock("./catalog-sync-files", async (importOriginal) => ({
	...(await importOriginal<typeof import("./catalog-sync-files")>()),
	listR2Files: mocks.r2Files,
	processAndCheckpointR2FileBatch: mocks.r2Batch,
	processAndSyncUploadData: async () => fileResult,
}));
vi.mock("./catalog-sync-search", () => ({
	reconcileSearch: async () => ({ complete: true }),
}));
import { CatalogSyncWorkflow } from "./catalog-sync-workflow";
import { McpScanWorkflow } from "./mcp-scan-workflow";

const ctx = {} as ExecutionContext;
const env = {} as CloudflareEnv;
const fileResult = {
	source: "claude",
	appsCount: 2,
	inserted: 0,
	updated: 0,
	failed: 0,
	errors: [],
	sourceAppIds: [],
};
const app = {
	id: "catalog",
	name: "Fictional",
	toolSource: "upstream_mcp",
	mcpEndpointNormalized: "https://fictional.example/mcp",
};
const baseApps = [
	{ id: "base", name: "Fictional", organizationId: "org", metadata: {} },
	{
		id: "other-base",
		name: "Other",
		organizationId: "other-org",
		metadata: {},
	},
];
const healthyScan = {
	status: "healthy",
	checkedAt: "2026-11-18T00:00:00.000Z",
	tools: [],
};

function checkpointedStep() {
	const completed = new Map<string, unknown>();
	return {
		do: async (name: string, ...args: unknown[]) => {
			if (!completed.has(name)) {
				const callback = args.at(-1) as () => Promise<unknown>;
				completed.set(name, await callback());
			}
			return completed.get(name);
		},
	} as never;
}

function runScan() {
	return new McpScanWorkflow(ctx, env).run(
		{ instanceId: "workflow", payload: {} } as never,
		checkpointedStep(),
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.scanApp.mockResolvedValue(healthyScan);
	mocks.catalogToolSync.mockResolvedValue({
		drifts: [],
		added: 0,
		removed: 0,
		updated: 0,
	});
	mocks.sync.mockResolvedValue({ errors: [] });
	mocks.refresh.mockResolvedValue({ flagged: 1, cleared: 0 });
});

it("records live catalog and installed schema changes, leaving manifest-only tools alone", async () => {
	mocks.installedApps.mockResolvedValue([
		app,
		{ ...app, id: "blocked-catalog", name: "Blocked provider" },
	]);
	const tools = [{ name: "search_pages", outputSchema: { type: "object" } }];
	mocks.scanApp.mockImplementation(async (_env, target) => ({
		...healthyScan,
		status: target.id === app.id ? "healthy" : "blocked",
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
	mocks.sync
		.mockResolvedValueOnce({
			errors: [],
			results: [
				{ toolName: "search_pages", action: "updated", schemaChanged: true },
				{ toolName: "list_docs", action: "updated" },
			],
		})
		.mockResolvedValueOnce({
			errors: [],
			results: [
				{ toolName: "find_pages", action: "updated", schemaChanged: true },
			],
		});
	await new CatalogSyncWorkflow(ctx, env).run(
		{ payload: { syncType: "upload", data: {}, syncLogId: "sync" } } as never,
		checkpointedStep(),
	);
	expect(mocks.catalogToolSync).toHaveBeenCalledExactlyOnceWith(
		{},
		app.id,
		tools,
	);
	expect(mocks.catalogSyncLog.mock.lastCall).toMatchObject([
		{},
		"sync",
		{
			status: "completed",
			details: {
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
			},
		},
	]);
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
		...fileResult,
		filename: filePath,
		appsCount: 26,
		workItemsCount: 26,
		inserted: 1,
	}));
	mocks.installedApps.mockResolvedValue([]);

	const step = checkpointedStep();
	const workflow = new CatalogSyncWorkflow(ctx, env);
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
	expect(mocks.catalogSyncLog).toHaveBeenCalledWith({}, "sync", {
		appsDiscovered: 52,
		source: "claude",
	});
	vi.clearAllMocks();
	expect(await workflow.run(event, step)).toEqual(result);
	expect(mocks.catalogSyncLog).not.toHaveBeenCalled();
	expect(mocks.r2Batch).not.toHaveBeenCalled();
});

describe("MCP scan sync failures", () => {
	it.each([
		["auth", "sign-in needed"],
		["timeout", "timed out"],
		["protocol", "invalid answer"],
		["dns", "unreachable"],
		["unknown", "internal"],
	])("stores only the safe reason for %s", async (errorClass, reason) => {
		mocks.scanApp.mockResolvedValueOnce({
			status: "unhealthy",
			checkedAt: healthyScan.checkedAt,
			errorClass,
			errorMessage: "private provider text",
		});
		await runScan();
		expect(mocks.health).toHaveBeenCalledWith(
			{},
			app.id,
			expect.objectContaining({ scanFailure: reason, errorMessage: reason }),
		);
	});

	it("creates reviews for valid changes before recording a failed scan with policy errors", async () => {
		mocks.sync.mockResolvedValueOnce({
			errors: ["Tool publish_page has invalid policy"],
		});
		const result = await runScan();
		for (const { id, name, organizationId } of baseApps) {
			expect(mocks.review).toHaveBeenCalledWith(
				{},
				{ appId: id, appName: name, organizationId },
			);
		}
		expect(mocks.recordFailure).toHaveBeenCalledExactlyOnceWith(
			{},
			app.id,
			healthyScan.checkedAt,
			"internal",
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
			expect(await runScan()).toMatchObject({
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
