import type { AppAdapter } from "@tedix/db/schema/adapters";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	getAppById: vi.fn(),
	getEnabledAdapters: vi.fn(),
	getBindingsBatch: vi.fn(),
	getUniqueSecretIds: vi.fn(),
	fetchAppSecretsForHydration: vi.fn(),
	fetchOrgSecretsForHydration: vi.fn(),
	decryptAppSecret: vi.fn(),
	decryptSecret: vi.fn(),
}));

vi.mock("@tedix/db/queries/app-records", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getAppById: mocks.getAppById,
}));
vi.mock("@tedix/db/queries/adapters", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getEnabledAdapters: mocks.getEnabledAdapters,
}));
vi.mock(
	"@tedix/db/queries/app-adapter-secret-bindings",
	async (importOriginal) => ({
		...(await importOriginal<Record<string, unknown>>()),
		getBindingsBatch: mocks.getBindingsBatch,
		getUniqueSecretIds: mocks.getUniqueSecretIds,
		fetchAppSecretsForHydration: mocks.fetchAppSecretsForHydration,
		fetchOrgSecretsForHydration: mocks.fetchOrgSecretsForHydration,
	}),
);
vi.mock("@tedix/db/utils/secrets-encryption", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	decryptAppSecret: mocks.decryptAppSecret,
	decryptSecret: mocks.decryptSecret,
}));

import { InternalAdapter } from "./internal";
import { AdapterRegistry } from "./registry";
import { hydrateAdapterSecrets } from "./registry-secret-hydration";

const PRIVATE_ID = "private-secret-id";
const PRIVATE_TEXT = "private-secret-value";

describe("AdapterRegistry search timeout", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("clears the timer and removes the caller's abort listener when search finishes", async () => {
		mocks.getEnabledAdapters.mockResolvedValueOnce([
			{
				id: "adapter-internal",
				adapterType: "internal",
				config: { endpoint: "/example" },
			},
		]);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(InternalAdapter.prototype, "search").mockResolvedValue({
			success: true,
			items: [],
			source: "internal",
		});
		const registry = new AdapterRegistry({} as never, {});
		await registry.loadAdaptersForApp("app-test");

		vi.useFakeTimers();
		const { signal } = new AbortController();
		const addListener = vi.spyOn(signal, "addEventListener");
		const removeListener = vi.spyOn(signal, "removeEventListener");

		await expect(
			registry.searchAll("example", { timeout: 1_000 }, { env: {}, signal }),
		).resolves.toMatchObject({ success: true });

		expect(vi.getTimerCount()).toBe(0);
		expect(addListener).toHaveBeenCalledOnce();
		expect(removeListener).toHaveBeenCalledWith(
			"abort",
			addListener.mock.calls[0]?.[1],
		);
	});
});

describe("AdapterRegistry secret hydration diagnostics", () => {
	beforeEach(() => vi.clearAllMocks());
	afterEach(() => vi.restoreAllMocks());

	it("keeps adapter loading available after a binding read failure without logging the thrown text", async () => {
		mocks.getEnabledAdapters.mockResolvedValue([
			{ id: PRIVATE_ID, adapterType: "unsupported" },
		]);
		mocks.getBindingsBatch.mockRejectedValue(
			new Error(PRIVATE_TEXT, { cause: new TypeError(PRIVATE_ID) }),
		);
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const registry = new AdapterRegistry({} as never, {
			SECRETS_MASTER_KEY: "test-master-key",
		});

		await expect(
			registry.loadAdaptersForApp("app-private"),
		).resolves.toBeUndefined();
		expect(logged).toHaveBeenCalledWith({
			component: "api.adapter-registry",
			event: "adapter_secret_hydration_failed",
			stage: "fetch_bindings",
			exception: { type: "Error", cause: { type: "TypeError" } },
		});
		expect(JSON.stringify(logged.mock.calls)).not.toMatch(
			/private-secret-value|private-secret-id|app-private/,
		);
	});

	it.each([
		["app", "decrypt_app_secret"],
		["org", "decrypt_org_secret"],
	] as const)(
		"continues after %s secret decryption fails without logging secret data",
		async (scope, stage) => {
			const adapter = {
				id: "shopify-adapter",
				adapterType: "shopify",
				config: { storeDomain: "example.myshopify.com" },
			} as AppAdapter;
			const secret = { id: PRIVATE_ID, encryptedValue: PRIVATE_TEXT };
			mocks.getBindingsBatch.mockResolvedValueOnce(
				new Map([
					[
						adapter.id,
						[
							{
								configPath: "storefrontToken",
								secretScope: scope,
								secretId: secret.id,
							},
						],
					],
				]),
			);
			mocks.getUniqueSecretIds.mockReturnValueOnce({
				appSecretIds: scope === "app" ? [secret.id] : [],
				orgSecretIds: scope === "org" ? [secret.id] : [],
			});
			mocks.getAppById.mockResolvedValue({ organizationId: "org-private" });
			mocks.fetchAppSecretsForHydration.mockResolvedValue([secret]);
			mocks.fetchOrgSecretsForHydration.mockResolvedValue([secret]);
			mocks.decryptAppSecret.mockRejectedValue(new Error(PRIVATE_TEXT));
			mocks.decryptSecret.mockRejectedValue(new Error(PRIVATE_TEXT));
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});
			vi.spyOn(console, "warn").mockImplementation(() => {});

			const [result] = await hydrateAdapterSecrets(
				{} as never,
				{ SECRETS_MASTER_KEY: "test-master-key" },
				[adapter],
				"app-private",
			);

			expect(result?.config).toMatchObject({ _healthStatus: "unhealthy" });
			expect(result?.config).not.toHaveProperty("storefrontToken");
			expect(logged).toHaveBeenCalledWith({
				component: "api.adapter-registry",
				event: "adapter_secret_hydration_failed",
				stage,
				exception: { type: "Error" },
			});
			expect(JSON.stringify(logged.mock.calls)).not.toMatch(
				/private-secret-value|private-secret-id|app-private|org-private/,
			);
		},
	);
});
describe("AdapterRegistry health checks", () => {
	afterEach(() => vi.restoreAllMocks());

	it("returns a row for every adapter when one health check throws", async () => {
		mocks.getEnabledAdapters.mockResolvedValueOnce([
			{
				id: "internal",
				adapterType: "internal",
				config: { endpoint: "/health" },
			},
			{
				id: "custom",
				adapterType: "custom",
				config: { baseUrl: "https://example.test" },
			},
		]);
		mocks.getBindingsBatch.mockResolvedValueOnce(new Map());
		mocks.getUniqueSecretIds.mockReturnValueOnce({
			appSecretIds: [],
			orgSecretIds: [],
		});
		const registry = new AdapterRegistry({} as never, {
			SECRETS_MASTER_KEY: "test-master-key",
		});
		await registry.loadAdaptersForApp("app-test");
		vi.spyOn(
			registry.getAdapterById("internal")!,
			"healthCheck",
		).mockRejectedValue(
			new Error(PRIVATE_TEXT, { cause: new TypeError(PRIVATE_ID) }),
		);
		vi.spyOn(
			registry.getAdapterById("custom")!,
			"healthCheck",
		).mockResolvedValue({
			healthy: true,
			latencyMs: 12,
		});
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(registry.checkHealth({ env: {} })).resolves.toEqual([
			{ adapter: "internal", healthy: false, error: "Health check failed" },
			{ adapter: "custom", healthy: true, latencyMs: 12 },
		]);
		expect(logged.mock.calls).toEqual([
			[
				{
					component: "api.adapter-registry",
					event: "adapter_health_check_failed",
					adapter: "internal",
					exception: { type: "Error", cause: { type: "TypeError" } },
				},
			],
		]);
	});
});
