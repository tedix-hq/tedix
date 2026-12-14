import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	apps: vi.fn(),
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
vi.mock("@tedix/db/queries/catalog/health-metrics", () => ({
	getCatalogAppsNeedingScan: mocks.apps,
	getCatalogScanBacklogSummary: mocks.backlog,
	updateCatalogAppHealthMetrics: vi.fn(),
}));
vi.mock("@tedix/db/queries/catalog/health-history", () => ({
	insertCatalogHealthHistory: vi.fn(),
}));
vi.mock("@tedix/db/queries/catalog/catalog-tool-sync", () => ({
	syncCatalogMcpTools: vi.fn(async () => ({
		drifts: [],
		added: 0,
		removed: 0,
		updated: 0,
	})),
}));
vi.mock("@tedix/db/queries/catalog/drift-reports", () => ({
	resolveDriftReport: mocks.resolveDrift,
}));
vi.mock("@tedix/db/queries/catalog/sync-tools-to-app", () => ({
	syncCatalogToolsToApp: mocks.sync,
}));
vi.mock("@tedix/db/queries/catalog/vendor-variants", () => ({
	refreshCatalogShadowedVariantsForApps: mocks.refresh,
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
import { McpScanWorkflow } from "./mcp-scan-workflow";

async function run() {
	const workflow = new McpScanWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	return workflow.run(
		{ instanceId: "workflow", payload: {} } as never,
		{
			do: async (_name: string, ...args: unknown[]) => {
				const callback = args.at(-1) as () => Promise<unknown>;
				return callback();
			},
		} as never,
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
			mcpEndpointHash: "hash",
		},
	]);
	mocks.baseApps.mockResolvedValue([
		{ id: "base", name: "Fictional", organizationId: "org", metadata: {} },
		{ id: "other-base", name: "Other", organizationId: "org", metadata: {} },
	]);
	mocks.backlog.mockResolvedValue({ dueNow: 0 });
	mocks.sync.mockResolvedValue({ errors: [] });
	mocks.listChanged.mockResolvedValue(undefined);
	mocks.refresh.mockResolvedValue({ flagged: 1, cleared: 0 });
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
