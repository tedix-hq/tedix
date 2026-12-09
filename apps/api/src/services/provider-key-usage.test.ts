import { workersAiKeyExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { recordProviderKeyUsage } from "./provider-key-usage";

const mocks = vi.hoisted(() => ({
	executions: vi.fn(),
	insert: vi.fn(),
	price: vi.fn(),
}));
vi.mock("@tedix/db/queries/provider-executions", () => ({
	getProviderExecutionsByIds: mocks.executions,
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	insertCallCosts: mocks.insert,
}));
vi.mock("./provider-model-pricing", () => ({
	createProviderUsagePricer: () => mocks.price,
}));

const identity = workersAiKeyExecutionIdentity({
	account: "orgacct123",
	model: "@cf/openai/gpt-oss-120b",
});
const execution = {
	...identity,
	id: "00000000-0000-4000-8000-000000000001",
	organizationId: "org-1",
	tediId: "tedi-1",
	runId: "run-1",
	workItemId: "work-1",
	settlementMode: "external",
};
const request = {
	organizationId: "org-1",
	executionId: execution.id,
	inputTokens: 1000,
	outputTokens: 200,
	cachedInputTokens: 400,
};
const run = (overrides = {}) =>
	recordProviderKeyUsage({
		db: {} as never,
		env: { AI_GATEWAY_ACCOUNT_ID: "tedix-account" } as never,
		request: { ...request, ...overrides },
	});

describe("recordProviderKeyUsage", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.executions.mockResolvedValue([execution]);
		mocks.insert.mockImplementation(async (_db, rows) => rows);
		mocks.price.mockResolvedValue({
			costUsd: 0.0012,
			rateVersionId: "rate-1",
			reason: null,
		});
	});

	it("prices the tokens at Tedix's Workers AI rate and writes one execution-keyed row", async () => {
		expect(await run()).toEqual({ recorded: true });
		expect(mocks.price).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: "workers-ai",
				deploymentScope: JSON.stringify(["workers-ai", "tedix-account"]),
			}),
			{
				inputTokens: 1000,
				outputTokens: 200,
				cacheReadTokens: 400,
				cacheWriteTokens: 0,
			},
		);
		expect(mocks.insert.mock.calls[0]![1]).toEqual([
			expect.objectContaining({
				orgId: "org-1",
				gatewayLogId: `provider-key:${execution.id}`,
				executionId: execution.id,
				provider: "workers-ai",
				providerResource: "orgacct123",
				estimatedCostUsd: 0.0012,
				costBasis: "governed_estimate",
				dataQuality: "ok",
			}),
		]);
	});

	it("keeps an unpriced call as evidence without a cost", async () => {
		mocks.price.mockResolvedValue({
			costUsd: null,
			rateVersionId: null,
			reason: "missing_rate",
		});
		await run();
		expect(mocks.insert.mock.calls[0]![1][0]).toMatchObject({
			estimatedCostUsd: null,
			costReason: "missing_rate",
			dataQuality: "quarantined_no_pricing",
		});
	});

	it.each([["another organization's execution", { organizationId: "org-2" }]])(
		"writes nothing for %s",
		async (_name, overrides) => {
			expect(await run(overrides)).toEqual({ recorded: false });
			expect(mocks.insert).not.toHaveBeenCalled();
		},
	);

	it("writes nothing for a call Tedix paid", async () => {
		mocks.executions.mockResolvedValue([
			{ ...execution, settlementMode: "managed" },
		]);
		expect(await run()).toEqual({ recorded: false });
		expect(mocks.insert).not.toHaveBeenCalled();
	});
});
