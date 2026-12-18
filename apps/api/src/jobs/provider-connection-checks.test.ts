import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	due: vi.fn(),
	defer: vi.fn(),
	save: vi.fn(),
	test: vi.fn(),
	catalog: vi.fn(),
	secret: vi.fn(),
	decrypt: vi.fn(),
	providers: vi.fn(),
	probe: vi.fn(),
}));
vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/model-catalog", () => ({
	getPublishedModelCatalog: mocks.catalog,
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: mocks.secret,
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: mocks.providers,
}));
vi.mock("@tedix/db/queries/provider-connection-checks", () => ({
	deferProviderConnectionCheck: mocks.defer,
	listDueProviderConnectionChecks: mocks.due,
	saveProviderConnectionCheck: mocks.save,
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: mocks.decrypt,
}));
vi.mock("../services/gateway-probe", () => ({
	probeGatewayConnection: mocks.probe,
}));
vi.mock("../services/provider-test-guard", () => ({
	providerTestGuard: () => ({}),
}));
vi.mock("../services/provider-key-test", async (importOriginal) => ({
	...(await importOriginal<typeof import("../services/provider-key-test")>()),
	testProviderKey: mocks.test,
}));
import { runProviderConnectionChecks } from "./provider-connection-checks";
import { PlatformCronPathError } from "./platform-cron-receipts";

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

const gatewayCandidate = {
	...candidate("gateway", {}),
	provider: {
		models: {},
		gateway: {
			baseUrl: "https://gateway.example.com",
			keySecretRef: "K",
			headerSecretRefs: { "x-team": "TEAM" },
		},
	},
};

const storedSecret = {
	id: "s1",
	updatedAt: "t",
	keyVersion: 1,
	encryptedValue: "x",
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.test.mockResolvedValue({ ok: true });
	mocks.catalog.mockResolvedValue({
		entries: [{ provider: "aws-bedrock", modelId: "catalog-model" }],
	});
	mocks.secret.mockResolvedValue(storedSecret);
	mocks.providers.mockResolvedValue({});
	mocks.decrypt.mockResolvedValue("secret");
});

describe("scheduled Bedrock key check", () => {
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

it("defers a due provider without a secret reference", async () => {
	mocks.defer.mockClear();
	mocks.save.mockClear();
	const withoutSecret = {
		organizationId: "org-1",
		providerId: "without-secret",
		provider: { apiKey: { vendor: "openai" }, models: {} },
		secretId: null,
		secretUpdatedAt: null,
		secretVersion: null,
	};
	mocks.due.mockResolvedValue([withoutSecret]);
	const checkedAt = "2026-12-13T00:33:00.000Z";

	expect(
		await runProviderConnectionChecks(
			{ SECRETS_MASTER_KEY: "m" } as CloudflareEnv,
			Date.parse(checkedAt) + 10_000,
		),
	).toEqual({ working: 0, error: 0, changed: 1, refused: 0 });
	expect(mocks.defer).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		withoutSecret,
		checkedAt,
	);
	expect(mocks.save).not.toHaveBeenCalled();
});

it("checks the next provider in the same tick after 48 refusals", async () => {
	mocks.test.mockImplementation(async ({ model }) =>
		model === "allowed" ? { ok: true } : { ok: false, refused: true },
	);
	const refused = Array.from({ length: 48 }, (_, index) =>
		candidate(`refused-${index}`, { blocked: {} }),
	);
	const other = candidate("other", { allowed: {} });
	mocks.due.mockImplementation(async (_db, _cutoff, limit: number) =>
		[...refused, other].slice(0, limit),
	);
	const checkedAt = "2026-12-13T00:33:00.000Z";

	expect(
		await runProviderConnectionChecks(
			{ SECRETS_MASTER_KEY: "m" } as CloudflareEnv,
			Date.parse(checkedAt),
		),
	).toEqual({ working: 1, error: 0, changed: 0, refused: 48 });
	expect(mocks.due).toHaveBeenLastCalledWith(
		expect.anything(),
		"2026-12-12T00:33:00.000Z",
		expect.any(Number),
	);
	expect(
		mocks.defer.mock.calls.map(([, provider, at]) => [provider, at]),
	).toEqual(refused.map((provider) => [provider, checkedAt]));
	expect(mocks.save.mock.calls).toEqual([
		[expect.anything(), other, { checkedAt, ok: true }],
	]);
});

it.each([
	["provider key", candidate("unreadable-key", { nova: {} })],
	["gateway header", gatewayCandidate],
] as const)(
	"saves an unreadable %s as a failed check",
	async (kind, provider) => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			if (kind === "gateway header") mocks.decrypt.mockResolvedValueOnce("key");
			mocks.decrypt.mockRejectedValueOnce(new Error("sensitive detail"));
			mocks.due.mockResolvedValue([provider]);
			const checkedAt = "2026-12-13T00:33:00.000Z";

			expect(
				await runProviderConnectionChecks(
					{ SECRETS_MASTER_KEY: "m" } as CloudflareEnv,
					Date.parse(checkedAt),
				),
			).toEqual({ working: 0, error: 1, changed: 0, refused: 0 });
			expect(mocks.save).toHaveBeenCalledExactlyOnceWith(
				expect.anything(),
				provider,
				{
					checkedAt,
					ok: false,
				},
			);
			expect(mocks.defer).not.toHaveBeenCalled();
			expect(mocks.test).not.toHaveBeenCalled();
			expect(mocks.probe).not.toHaveBeenCalled();
			expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({
				exception: { type: "Error" },
			});
			expect(log.mock.calls[0]![0]).not.toContain("sensitive detail");
		} finally {
			log.mockRestore();
		}
	},
);

it("rejects a gateway header database read error without saving a result", async () => {
	const readError = new Error("database unavailable");
	mocks.due.mockResolvedValue([gatewayCandidate]);
	mocks.secret
		.mockResolvedValueOnce(storedSecret)
		.mockRejectedValueOnce(readError);
	await expect(
		runProviderConnectionChecks(
			{ SECRETS_MASTER_KEY: "m" } as CloudflareEnv,
			0,
		),
	).rejects.toMatchObject({
		constructor: PlatformCronPathError,
		cause: readError,
	});
	expect(mocks.save).not.toHaveBeenCalled();
	expect(mocks.defer).not.toHaveBeenCalled();
});
