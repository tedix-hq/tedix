import { expect, it, vi } from "vite-plus/test";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));

const mocks = vi.hoisted(() => ({
	updateStatus: vi.fn(),
}));
vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => ({}),
}));
vi.mock("./core-store-step", () => ({
	withCoreStoreSteps: (_env: unknown, step: unknown) => step,
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	getAppMetadataJson: () => ({}),
}));
vi.mock("@tedix/db/queries/content-sources", () => ({
	listAppsWithContentSources: async () => [],
	updateContentSourceIngestStatus: mocks.updateStatus,
}));

import { ContentSyncWorkflow } from "./content-sync";

it("marks the source failed when its ingestion workflow cannot be created", async () => {
	const workflow = new ContentSyncWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	(workflow as unknown as { env: Partial<CloudflareEnv> }).env = {
		CONTENT_INGESTION_WORKFLOW: {
			create: async () => {
				throw new Error("workflow quota exceeded");
			},
		} as unknown as Workflow,
	};
	// The status write also fails; the create error must still be reported.
	mocks.updateStatus.mockRejectedValueOnce(new Error("D1 unavailable"));
	vi.spyOn(console, "error").mockImplementation(() => {});

	const result = await (
		workflow as unknown as {
			triggerIngestionForApp: (
				app: unknown,
				force: boolean,
			) => Promise<{ results: Array<{ success: boolean; error?: string }> }>;
		}
	).triggerIngestionForApp(
		{
			appId: "app-1",
			appName: "Docs",
			appSlug: "docs",
			syncInterval: "daily",
			sources: [
				{
					id: "src-1",
					sourceUrl: "https://example.com/guide",
					sourceType: "webpage",
					lastIngestedAt: null,
				},
			],
		},
		true,
	);

	expect(mocks.updateStatus).toHaveBeenCalledWith(expect.anything(), "src-1", {
		lastIngestStatus: "failed",
		lastError: "workflow quota exceeded",
	});
	expect(result.results).toEqual([
		expect.objectContaining({
			success: false,
			error: "workflow quota exceeded",
		}),
	]);
});
