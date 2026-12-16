import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	due: vi.fn(),
	test: vi.fn(),
	catalog: vi.fn(),
}));
vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/model-catalog", () => ({
	getPublishedModelCatalog: mocks.catalog,
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: async () => ({
		id: "s1",
		updatedAt: "t",
		keyVersion: 1,
		encryptedValue: "x",
	}),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: async () => ({}),
}));
vi.mock("@tedix/db/queries/provider-connection-checks", () => ({
	listDueProviderConnectionChecks: mocks.due,
	saveProviderConnectionCheck: vi.fn(),
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: async () => "secret",
}));
vi.mock("../services/provider-test-guard", () => ({
	providerTestGuard: () => ({}),
}));
vi.mock("../services/provider-key-test", async (importOriginal) => ({
	...(await importOriginal<typeof import("../services/provider-key-test")>()),
	testProviderKey: mocks.test,
}));
import { runProviderConnectionChecks } from "./provider-connection-checks";

const candidate = (providerId: string, models: Record<string, unknown>) => ({
	organizationId: "org-1",
	providerId,
	provider: {
		apiKey: { vendor: "aws-bedrock", region: "eu-west-1", secretRef: "K" },
		models,
	},
	secretId: "s1",
	secretUpdatedAt: "t",
	secretVersion: "1",
});

describe("scheduled Bedrock key check", () => {
	beforeEach(() => {
		mocks.test.mockReset().mockResolvedValue({ ok: true });
		mocks.catalog.mockReset().mockResolvedValue({
			entries: [{ provider: "aws-bedrock", modelId: "catalog-model" }],
		});
	});

	it("tests a key on its first turned-on model, and on the catalog model when it lists none", async () => {
		mocks.due.mockResolvedValue([
			candidate("with-models", { "hidden-model": { hidden: true }, nova: {} }),
			candidate("without-models", {}),
		]);
		await runProviderConnectionChecks(
			{ SECRETS_MASTER_KEY: "m" } as CloudflareEnv,
			0,
		);
		expect(mocks.test.mock.calls.map(([input]) => input.model).sort()).toEqual([
			"catalog-model",
			"nova",
		]);
	});
});
