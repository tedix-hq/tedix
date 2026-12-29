import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));
const mocks = vi.hoisted(() => ({
	import: vi.fn(),
	publish: vi.fn(),
	app: vi.fn(),
	metadata: vi.fn(),
	list: vi.fn(),
	discovery: vi.fn(),
	projection: vi.fn(),
	review: vi.fn(),
	writeCapabilityReport: vi.fn(async () => ({
		totalTools: 0,
		totalApps: 0,
		listed: 0,
		truncated: false,
		items: [],
		summary: "Every tool declares a write capability.",
	})),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/apps", () => ({
	getAppMetadataById: mocks.metadata,
	getLinkedOpenApiCatalogSnapshot: async () => null,
	listApiSyncApps: mocks.list,
}));
vi.mock("@tedix/db/queries/app-records", () => ({ getAppById: mocks.app }));
vi.mock("@tedix/db/queries/catalog/catalog-surface-sync", () => ({
	projectCatalogToolsFromBaseApp: mocks.projection,
}));
vi.mock("@tedix/db/queries/catalog/write-capability", () => ({
	reportUnclassifiedWriteCapability: mocks.writeCapabilityReport,
}));
vi.mock("../lib/mcp-cache-invalidation", () => ({
	publishMcpListChangedEvents: mocks.publish,
}));
vi.mock("../services/openapi-tool-import", () => ({
	executeOpenApiToolImport: mocks.import,
}));
vi.mock("../services/google-discovery-tool-import", () => ({
	runGoogleDiscoveryToolImport: mocks.discovery,
}));
vi.mock("../services/tool-review-approvals", () => ({
	ensurePendingToolReviewApprovals: mocks.review,
}));
import {
	OpenApiSyncWorkflow,
	type OpenApiSyncWorkflowInput,
} from "./openapi-sync-workflow";

async function run(
	dryRun = false,
	payload: OpenApiSyncWorkflowInput = { appId: "app" },
) {
	const step = {
		do: async (_name: string, callback: () => Promise<unknown>) => callback(),
	};
	const instance = new OpenApiSyncWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	(instance as unknown as { env: CloudflareEnv }).env = {} as CloudflareEnv;
	return instance.run(
		{ payload: { ...payload, dryRun } } as never,
		step as never,
	);
}

describe("OpenAPI sync inventory activation", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.metadata.mockResolvedValue({});
		mocks.list.mockResolvedValue([]);
		mocks.app.mockResolvedValue({
			id: "app",
			organizationId: "org",
			name: "Graph",
			slug: "graph",
			customMcpDomain: "graph.example.test",
		});
		mocks.import.mockImplementation(async (_db, input) => ({
			appId: input.appId,
			dryRun: input.dryRun,
			created: 0,
			updated: 1,
			deleted: 0,
			inSync: 0,
			failed: 0,
			items: [],
		}));
	});
	it("requests review without exposing an applied import", async () => {
		await run();
		expect(mocks.review).toHaveBeenCalledWith(
			{},
			{
				appId: "app",
				appName: "Graph",
				organizationId: "org",
			},
		);
		expect(mocks.publish).not.toHaveBeenCalled();
	});
	it("requests review for tools already written by the create request", async () => {
		mocks.import.mockResolvedValue({
			appId: "app",
			dryRun: false,
			created: 0,
			updated: 0,
			deleted: 0,
			inSync: 1,
			failed: 0,
			items: [],
		});
		await run(false, { appId: "app", reviewExistingTools: true });
		expect(mocks.review).toHaveBeenCalledExactlyOnceWith(
			{},
			{ appId: "app", appName: "Graph", organizationId: "org" },
		);
		expect(mocks.publish).not.toHaveBeenCalled();
	});
	it("does not invalidate inventory for dry runs", async () => {
		await run(true);
		expect(mocks.publish).not.toHaveBeenCalled();
		expect(mocks.app).not.toHaveBeenCalled();
	});
});
