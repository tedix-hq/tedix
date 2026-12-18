import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { providersOverSpendLimit } from "./model-catalog-spend-limits";

const mocks = vi.hoisted(() => ({ spend: vi.fn() }));
vi.mock("@tedix/db/queries/billing/provider-key-spend", async (original) => ({
	...(await original<object>()),
	sumProviderKeySpend: mocks.spend,
}));

const openaiKey = (id: string, monthlySpendLimitUsd?: number) =>
	({
		name: id,
		kind: "api_key" as const,
		enabled: true,
		billing: "Your own key",
		apiKey: {
			vendor: "openai" as const,
			secretRef: `PROVIDER_${id}`,
		},
		chatProviders: ["openai" as const],
		efforts: [],
		models: {},
		...(monthlySpendLimitUsd === undefined ? {} : { monthlySpendLimitUsd }),
	}) as RunnerProviders[string];

const entries = [
	{ ref: "openai/gpt-5", provider: "openai", modelId: "gpt-5" },
] as never;

const overLimit = (
	providers: RunnerProviders,
	spent: Record<string, number>,
) => {
	mocks.spend.mockImplementation(
		async (_db, query?: { keyInstance?: { id: string } }) => ({
			costUsd: spent[query?.keyInstance?.id ?? ""] ?? 0,
			calls: 1,
		}),
	);
	return providersOverSpendLimit({
		db: {} as never,
		organizationId: "org-1",
		providers,
		entries,
		nowMs: Date.parse("2026-12-09T12:00:00Z"),
	});
};

describe("providersOverSpendLimit — several keys for one vendor", () => {
	beforeEach(() => mocks.spend.mockReset());

	it("leaves the model allowed while a later key is still under its limit", async () => {
		const providers = {
			"key/openai-a": openaiKey("a", 1),
			"key/openai-b": openaiKey("b"),
		};
		expect(await overLimit(providers, { "key/openai-a": 5 })).toEqual(
			new Map(),
		);
	});

	it("blocks the model when every key is at or over its limit", async () => {
		const providers = {
			"key/openai-a": openaiKey("a", 1),
			"key/openai-b": openaiKey("b", 2),
		};
		const blocked = await overLimit(providers, {
			"key/openai-a": 5,
			"key/openai-b": 2,
		});
		expect(blocked.get("openai/gpt-5")?.detail).toContain(
			"reached its monthly spend limit",
		);
	});
});
