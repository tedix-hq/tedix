import type { DbClient } from "@tedix/db/client";
import type { NewTediCallCost } from "@tedix/db/schema/tedis";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type {
	BedrockBucketUsage,
	BedrockUsageReader,
} from "../lib/aws-bedrock-usage";
import {
	bedrockMeterLogId,
	reconcileBedrockDailyCost,
	runBedrockUsageMeter,
} from "./bedrock-usage-meter";

const mocks = vi.hoisted(() => ({
	cursor: vi.fn(),
	existing: vi.fn(),
	insert: vi.fn(),
	gatewayUsage: vi.fn(),
	ledgerCost: vi.fn(),
	reconcile: vi.fn(),
	price: vi.fn(),
}));
vi.mock("@tedix/db/queries/platform-job-storage", () => ({
	getGatewayLogIngestionCursor: mocks.cursor,
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	getExistingGatewayLogIds: mocks.existing,
	insertCallCosts: mocks.insert,
}));
vi.mock("@tedix/db/queries/billing/bedrock-usage", () => ({
	BEDROCK_METER_GATEWAY_ID: "aws-cloudwatch",
	listGatewayBedrockConverseUsage: mocks.gatewayUsage,
	sumBedrockAccountLedgerCost: mocks.ledgerCost,
}));
vi.mock("@tedix/db/queries/billing/health", () => ({
	recordBillingProviderReconciliation: mocks.reconcile,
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
	});

	it("prices with Tedix's reference account when the metered account has no rate", async () => {
		mocks.price
			.mockResolvedValueOnce({
				costUsd: null,
				costMicros: null,
				rateVersionId: null,
				reason: "missing_rate",
			})
			.mockResolvedValueOnce({
				costUsd: 0.5,
				costMicros: 500_000n,
				rateVersionId: "rate-ref",
				reason: null,
			});
		await runBedrockUsageMeter(db, env, {
			now,
			policy,
			reader: fakeReader({
				"2026-12-09T11:15:00.000Z": usage({ outputTokens: 10, invocations: 1 }),
			}),
		});
		expect(mocks.price.mock.calls[1]![0].deploymentScope).toBe(
			JSON.stringify(["aws-bedrock", REFERENCE, "us-east-1", MODEL]),
		);
		const [rows] = mocks.insert.mock.calls[0]!.slice(1) as [NewTediCallCost[]];
		expect(rows[0]).toMatchObject({
			estimatedCostUsd: 0.5,
			rateVersionId: "rate-ref",
		});
	});

	it("does nothing without a policy or without credentials", async () => {
		expect(
			(await runBedrockUsageMeter(db, env, { now, policy: null })).status,
		).toBe("not_configured");
		expect((await runBedrockUsageMeter(db, env, { now, policy })).status).toBe(
			"missing_credentials",
		);
		expect(mocks.insert).not.toHaveBeenCalled();
	});
});

describe("reconcileBedrockDailyCost", () => {
	it("compares each day's Bedrock usage cost, before credits, with the account's ledger", async () => {
		mocks.ledgerCost.mockResolvedValue({
			costMicros: 14_100_000,
			rows: 30,
			unpricedRows: 0,
			meteredCostMicros: 14_000_000,
			gatewayCostMicros: 100_000,
		});
		const reader: BedrockUsageReader = {
			...fakeReader({}),
			readDailyServiceCost: async () => [
				{
					day: "2026-12-08",
					estimated: true,
					services: {
						"Claude Opus 5.5 (Amazon Bedrock Edition)": 14_680_000,
						"Amazon Bedrock": 20_000,
						"Amazon Simple Storage Service": 3_000_000,
					},
				},
			],
		};
		const result = await reconcileBedrockDailyCost(db, env, {
			now,
			policy,
			reader,
		});
		expect(result).toEqual({ status: "reconciled", days: 1, failures: [] });
		expect(mocks.ledgerCost).toHaveBeenCalledWith(db, {
			accountId: ACCOUNT,
			meteredOrganizationId: ORG,
			from: "2026-12-08T00:00:00.000Z",
			to: "2026-12-09T00:00:00.000Z",
		});
		expect(mocks.reconcile.mock.calls[0]![1]).toMatchObject({
			provider: "aws-bedrock",
			providerResource: ACCOUNT,
			providerCostMicros: 14_700_000,
			ledgerCostMicrosOverride: 14_100_000,
			usageRowCountOverride: 30,
		});
	});
});
