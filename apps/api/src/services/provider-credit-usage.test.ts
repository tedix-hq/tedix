import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { readProviderCreditUsage } from "./provider-credit-usage";

const mocks = vi.hoisted(() => ({ meter: vi.fn(), routing: vi.fn() }));
vi.mock("@tedix/db/queries/billing/bedrock-usage", () => ({
	readBedrockMeterSpend: mocks.meter,
}));
vi.mock("@tedix/db/queries/work-items/routing-outcome-summaries", () => ({
	sumRoutingSpendSince: mocks.routing,
}));
vi.mock("@tedix/api-contract/utils/runner-provider-resolution", () => ({
	routeCreditPoolId: (_: unknown, row: { provider: string }) => row.provider,
}));

const ID = "opencode/amazon-bedrock";
const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const ASOF = "2026-12-17T06:00:00.000Z";
const COVERED = "2026-12-17T11:30:00.000Z";
const context = { env: {}, db: {} } as unknown as BaseContext;
const providers = {
	[ID]: {
		name: "Amazon Bedrock",
		kind: "tedix_included",
		enabled: true,
		billing: "AWS startup credits",
		efforts: [],
		models: {},
		creditPool: {
			originalUsd: 10_000,
			expiresAt: "2027-06-01T00:00:00.000Z",
			awsAccountId: "111122223333",
			budget: { period: "day", usd: 400 },
			balance: { asOf: ASOF, remainingUsd: 5_000, windowSpentUsd: 100 },
		},
	},
} as unknown as RunnerProviders;

beforeEach(() => {
	vi.clearAllMocks();
	mocks.meter.mockResolvedValue({
		coveredThrough: COVERED,
		sinceUsd: 250,
		inWindowUsd: 250,
		unpricedRows: 0,
	});
	mocks.routing.mockResolvedValue([
		{ tool: "t3", model: "m", provider: ID, costUsd: 20, windowUsd: 20 },
	]);
});

describe("readProviderCreditUsage", () => {
	it("adds metered account spend, chats included, to runner spend after the meter's horizon", async () => {
		const [reading] = await readProviderCreditUsage(
			context,
			"org-1",
			providers,
			NOW,
		);
		expect(mocks.routing).toHaveBeenCalledWith(
			context.db,
			expect.objectContaining({ since: COVERED }),
		);
		expect(reading).toMatchObject({
			remainingUsd: 4_730,
			windowSpentUsd: 370,
			constraint: "ahead of budget",
		});
	});

	it("counts a run that spans two readings once beside the cautious figure", async () => {
		// Azure's $100 already holds $10 of a $30 run that finished after the reading.
		mocks.routing.mockImplementation(async (_db, { since }) => {
			const costUsd = since === ASOF ? 30 : 110;
			return [{ provider: ID, costUsd, windowUsd: costUsd }];
		});
		const pool = providers[ID]!.creditPool!;
		const [reading] = await readProviderCreditUsage(
			context,
			"org-1",
			{
				[ID]: {
					...providers[ID]!,
					creditPool: {
						...pool,
						awsAccountId: undefined,
						balance: { ...pool.balance!, reportedSpentUsd: 100 },
					},
				},
			},
			NOW,
		);
		expect(reading).toMatchObject({
			reportedSpentUsd: 100,
			measuredSpentUsd: 110,
			unreportedSpentUsd: 10,
			windowSpentUsd: 130,
		});
	});

	it("holds the pool when the meter has not covered the account recently", async () => {
		mocks.meter.mockResolvedValue({
			coveredThrough: "2026-12-17T09:00:00.000Z",
			sinceUsd: 0,
			inWindowUsd: 0,
			unpricedRows: 0,
		});
		const [reading] = await readProviderCreditUsage(
			context,
			"org-1",
			providers,
			NOW,
		);
		expect(reading?.constraint).toBe("spend unavailable");
	});
});
