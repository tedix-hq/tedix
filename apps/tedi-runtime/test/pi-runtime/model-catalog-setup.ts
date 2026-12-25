import { vi } from "vite-plus/test";

// Isolated Worker fixtures use scripted adapters and have no Postgres core.
// Native facets read this published catalog, no saved organization runner
// policy and no approval rules.
vi.mock("@tedix/db/queries/control-plane/system-policy", async (load) => {
	const { modelCatalogConfig, modelCatalogEntry } =
		await import("@tedix/api-contract/test/model-catalog");
	const definition = {
		modelCatalog: modelCatalogConfig([
			modelCatalogEntry("workers-ai/@cf/example/scripted"),
			modelCatalogEntry("azure-openai/gpt-5.6-terra"),
		]),
	};
	return {
		...(await load<
			typeof import("@tedix/db/queries/control-plane/system-policy")
		>()),
		getActiveSystemPolicyDefinition: async (_db: unknown, slug: string) =>
			slug === "model-catalog" ? definition : null,
	};
});
vi.mock("@tedix/db/queries/runner-policy", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: async () => undefined,
}));
vi.mock("@tedix/db/queries/os-approval-rules", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/os-approval-rules")>()),
	getOrganizationApprovalPolicy: vi.fn(
		async (_db: unknown, organizationId: string) => ({
			organizationId,
			revision: 0,
			rules: [],
		}),
	),
}));
