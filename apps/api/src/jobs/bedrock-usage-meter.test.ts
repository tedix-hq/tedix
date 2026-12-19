import type { DbClient } from "@tedix/db/client";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type {
	BedrockBucketUsage,
	BedrockUsageReader,
} from "../lib/aws-bedrock-usage";
import { bedrockMeterLogId, runBedrockUsageMeter } from "./bedrock-usage-meter";

const mocks = vi.hoisted(() => ({
	cursor: vi.fn(),
	advance: vi.fn(),
	existing: vi.fn(),
	insert: vi.fn(),
	gatewayUsage: vi.fn(),
	price: vi.fn(),
}));
vi.mock("@tedix/db/queries/gateway-log-ingestion", () => ({
	getGatewayLogIngestionCursor: mocks.cursor,
	advanceGatewayLogIngestionCursor: mocks.advance,
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	getExistingGatewayLogIds: mocks.existing,
	insertCallCosts: mocks.insert,
}));
vi.mock("@tedix/db/queries/billing/bedrock-usage", () => ({
	BEDROCK_METER_GATEWAY_ID: "aws-cloudwatch",
	bedrockMeterCoverageId: (org: string, account: string) =>
		`aws-cloudwatch:${org}:${account}`,
	listGatewayBedrockConverseUsage: mocks.gatewayUsage,
	sumBedrockAccountLedgerCost: vi.fn(),
}));
vi.mock("@tedix/db/queries/billing/health", () => ({
	recordBillingProviderReconciliation: vi.fn(),
}));
vi.mock("@tedix/db/queries/control-plane/system-policy", () => ({
	getActiveSystemPolicyDefinition: vi.fn(),
}));
vi.mock("../services/provider-model-pricing", () => ({
	createProviderUsagePricer: () => mocks.price,
}));

const db = {} as DbClient;
const ACCOUNT = "111122223333";
const REFERENCE = "444455556666";
const ORG = "org-1";
const MODEL = "global.anthropic.claude-opus-5-5";
const policy = {
	version: 1 as const,
	accounts: [
		{ accountId: ACCOUNT, organizationId: ORG, regions: ["us-east-1"] },
	],
};
const env = { AI_GATEWAY_LLM_ID: "llm", AWS_BEDROCK_ACCOUNT_ID: REFERENCE };
const now = new Date("2026-12-09T12:07:00.000Z");

function usage(partial: Partial<BedrockBucketUsage>): BedrockBucketUsage {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		invocations: 0,
		...partial,
	};
}

function fakeReader(
	buckets: Record<string, BedrockBucketUsage>,
): BedrockUsageReader {
	return {
		listModelIds: async () => [MODEL],
		readUsage: async () => new Map([[MODEL, new Map(Object.entries(buckets))]]),
		readDailyServiceCost: async () => [],
		readCredits: async () => [],
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.cursor.mockResolvedValue({
		lastLogCreatedAt: "2026-12-09T11:50:12.000Z",
	});
	mocks.existing.mockResolvedValue([]);
	mocks.insert.mockImplementation(async (_db, rows: NewTediCallCost[]) => rows);
	mocks.gatewayUsage.mockResolvedValue([]);
	mocks.price.mockResolvedValue({
		costUsd: 1.25,
		costMicros: 1_250_000n,
		rateVersionId: "rate-1",
		reason: null,
	});
});

describe("runBedrockUsageMeter", () => {
	it("writes uncharged per-model rows net of gateway calls, only for buckets the gateway has passed", async () => {
		mocks.existing.mockResolvedValue([
			bedrockMeterLogId({
				accountId: ACCOUNT,
				region: "us-east-1",
				modelId: MODEL,
				bucket: "2026-12-09T11:00:00.000Z",
			}),
		]);
		// One Converse call Tedix sent through the gateway with the same account.
		mocks.gatewayUsage.mockResolvedValue([
			{
				model: MODEL,
				snapshotAt: "2026-12-09T11:20:00.000Z",
				inputTokens: 1_300,
				outputTokens: 50,
				cacheReadTokens: 200,
				cacheWriteTokens: 100,
			},
		]);
		const result = await runBedrockUsageMeter(db, env, {
			now,
			policy,
			reader: fakeReader({
				"2026-12-09T11:00:00.000Z": usage({ inputTokens: 9, invocations: 1 }),
				"2026-12-09T11:15:00.000Z": usage({
					inputTokens: 5_000,
					outputTokens: 400,
					cacheReadTokens: 2_200,
					cacheWriteTokens: 300,
					invocations: 4,
				}),
				// Ends after the gateway cursor (11:50 floors to 11:45): not yet safe.
				"2026-12-09T11:45:00.000Z": usage({ inputTokens: 7, invocations: 1 }),
			}),
		});

		expect(result).toMatchObject({
			status: "metered",
			horizon: "2026-12-09T11:45:00.000Z",
			written: 1,
		});
		const [rows] = mocks.insert.mock.calls[0]!.slice(1) as [NewTediCallCost[]];
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			orgId: ORG,
			gatewayId: "aws-cloudwatch",
			snapshotAt: "2026-12-09T11:15:00.000Z",
			model: MODEL,
			provider: "aws-bedrock",
			providerResource: ACCOUNT,
			// Fresh 5000 - 1000 = 4000, plus cache 2000 read and 200 written.
			inputTokens: 6_200,
			outputTokens: 350,
			cacheReadTokens: 2_000,
			cacheWriteTokens: 200,
			sessionCount: 3,
			estimatedCostUsd: 1.25,
			dataQuality: "ok",
		});
		// Cost evidence only: nothing settles it against Tedix credits.
		expect(rows[0]!.executionId).toBeUndefined();
		expect(rows[0]!.billingReservationId).toBeUndefined();
		expect(mocks.advance).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				gatewayId: `aws-cloudwatch:${ORG}:${ACCOUNT}`,
				lastLogCreatedAt: "2026-12-09T11:45:00.000Z",
			}),
		);
	});

	it("keeps the account's coverage when a region fails, so pools do not miss its calls", async () => {
		const reader = fakeReader({});
		reader.readUsage = async ({ region }) => {
			if (region === "eu-west-1") throw new Error("throttled");
			return new Map();
		};
		const result = await runBedrockUsageMeter(db, env, {
			now,
			policy: {
				...policy,
				accounts: [
					{ ...policy.accounts[0]!, regions: ["us-east-1", "eu-west-1"] },
				],
			},
			reader,
		});
		expect(result.failures).toEqual(["111122223333/eu-west-1: throttled"]);
		expect(mocks.advance).not.toHaveBeenCalled();
	});
});
