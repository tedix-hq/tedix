import { expect, it, vi } from "vite-plus/test";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));
vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class NonRetryableError extends Error {},
}));

const mocks = vi.hoisted(() => ({
	updateStatus: vi.fn(),
}));
vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => ({}),
	withCoreStore: (_env: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	getAppById: async () => ({ slug: "docs", visibility: "private" }),
}));
vi.mock("@tedix/db/queries/content-sources", () => ({
	getContentSource: async (_db: unknown, id: string) => ({
		id,
		appId: "app-1",
		sourceType: "webpage",
		sourceUrl: "https://example.com/guide",
		title: null,
		config: null,
	}),
	updateContentSourceIngestStatus: mocks.updateStatus,
}));

import { ContentIngestionWorkflow } from "./content-ingestion";

it("marks the source failed when the workflow aborts before scraping", async () => {
	const workflow = new ContentIngestionWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	(workflow as unknown as { env: Partial<CloudflareEnv> }).env = {
		CONTENT_CMS_BUCKET: {} as R2Bucket,
	};
	const step = {
		do: (_name: string, _config: unknown, callback: () => unknown) =>
			callback(),
	};

	await expect(
		workflow.run(
			{ payload: { sourceId: "src-1", appId: "app-1" } } as never,
			step as never,
		),
	).rejects.toThrow("BROWSER binding not configured");

	expect(mocks.updateStatus).toHaveBeenLastCalledWith(
		expect.anything(),
		"src-1",
		{
			lastIngestStatus: "failed",
			lastError: "BROWSER binding not configured",
		},
	);
});
