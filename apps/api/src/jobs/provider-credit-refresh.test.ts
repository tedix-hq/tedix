import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import {
	appendRunnerPolicyRevision,
	listRunnerPolicyRevisions,
} from "@tedix/db/queries/runner-policy";
import type { BedrockUsageReader } from "../lib/aws-bedrock-usage";
import { refreshProviderCreditBalances } from "./provider-credit-refresh";

const mocks = vi.hoisted(() => ({ cursor: vi.fn(), ledger: vi.fn() }));
vi.mock("@tedix/db/queries/gateway-log-ingestion", () => ({
	getGatewayLogIngestionCursor: mocks.cursor,
}));
vi.mock("@tedix/db/queries/billing/bedrock-usage", () => ({
	bedrockMeterCoverageId: (org: string, account: string) =>
		`aws-cloudwatch:${org}:${account}`,
	sumBedrockAccountLedgerCost: mocks.ledger,
}));

const env = { CORE_STORE: "postgres" };
const NOW = new Date("2026-12-17T12:37:00.000Z");
const COVERED = "2026-12-17T12:00:00.000Z";
const ID = "opencode/amazon-bedrock";
const ACCOUNT = "111122223333";

const policy: OrganizationRunnerPolicy = {
	routing: {
		version: 1,
		nearLimitPercent: 10,
		signalMaxAgeMs: 300_000,
		rules: [
			{
				name: "default",
				tags: [],
				sizes: [],
				risks: [],
				routes: [{ executor: "claude-code" }],
			},
		],
		tools: {},
	},
	runners: ["claude-code"],
	providers: {
		[ID]: {
			name: "Amazon Bedrock",
			kind: "tedix_included",
			enabled: true,
			billing: "AWS credits",
			efforts: [],
			models: {},
			creditPool: {
				originalUsd: 10_000,
				expiresAt: "2027-06-01T00:00:00.000Z",
				awsAccountId: ACCOUNT,
				budget: { period: "day", usd: 150 },
				balance: {
					asOf: "2026-12-16T06:00:00.000Z",
					remainingUsd: 3_400,
					windowSpentUsd: 80,
				},
			},
		},
	},
};

function reader(
	overrides: Partial<BedrockUsageReader> = {},
): BedrockUsageReader {
	return {
		listModelIds: async () => [],
		readUsage: async () => new Map(),
		readDailyServiceCost: async () => [
			{
				day: "2026-12-17",
				services: { "Amazon Bedrock": 90_000_000, "Amazon EC2": 500_000_000 },
				estimated: true,
			},
		],
		readCredits: async () => [
			{
				creditId: "1",
				status: "ENABLED",
				currency: "USD",
				remaining: 3_000,
				endsAt: Date.parse("2027-06-01T00:00:00.000Z"),
				products: [],
			},
		],
		...overrides,
	};
}

async function fixture() {
	const { db, engine, close } = await createPGliteFacade();
	await engine.exec(`CREATE TABLE organizations (id text PRIMARY KEY);
		INSERT INTO organizations VALUES ('org');`);
	for (const migration of [
		"20261130122302_runner_policy",
		"20261130220451_runner-policy-reason",
	])
		await engine.exec(
			readFileSync(
				new URL(
					`../../../../packages/db/drizzle-pg/${migration}/migration.sql`,
					import.meta.url,
				),
				"utf8",
			),
		);
	await appendRunnerPolicyRevision(db, {
		organizationId: "org",
		expectedRevision: 0,
		policy,
		updatedAt: "2026-12-16T06:00:00.000Z",
		updatedBy: "owner",
	});
	return { db: db as unknown as DbClient, close };
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.cursor.mockResolvedValue({ lastLogCreatedAt: COVERED });
	mocks.ledger.mockImplementation(async (_db, { from }: { from: string }) => ({
		// 48 hours before the horizon, versus since UTC midnight.
		costMicros: from === "2026-12-15T12:00:00.000Z" ? 200_000_000 : 120_000_000,
		unpricedRows: 0,
	}));
});

describe("refreshProviderCreditBalances", () => {
	it("writes only the balance, keeping a lagging AWS estimate from adding headroom", async () => {
		const { db, close } = await fixture();
		try {
			await expect(
				refreshProviderCreditBalances(db, env, NOW, { reader: reader() }),
			).resolves.toMatchObject({ refreshed: 1, failed: 0 });
			const [latest, previous] = await listRunnerPolicyRevisions(db, "org", 2);
			expect(latest).toMatchObject({
				revision: 2,
				updatedBy: "provider-credit-refresh",
			});
			const before = previous!.policy;
			expect(latest!.policy).toEqual({
				...before,
				providers: {
					[ID]: {
						...before.providers![ID]!,
						creditPool: {
							...before.providers![ID]!.creditPool!,
							// $3,000 AWS estimate less the meter's last 48 hours.
							balance: {
								asOf: COVERED,
								remainingUsd: 2_800,
								windowSpentUsd: 120,
							},
						},
					},
				},
			});
		} finally {
			await close();
		}
	});

	it("re-reads after a concurrent edit and keeps it", async () => {
		const { db, close } = await fixture();
		try {
			let edited = false;
			const racing = reader({
				readCredits: async (input) => {
					if (!edited) {
						edited = true;
						const [current] = await listRunnerPolicyRevisions(db, "org", 1);
						await appendRunnerPolicyRevision(db, {
							organizationId: "org",
							expectedRevision: current!.revision,
							policy: { ...current!.policy, machineWriteMode: "off" },
							updatedAt: NOW.toISOString(),
							updatedBy: "owner",
						});
					}
					return reader().readCredits(input);
				},
			});
			await expect(
				refreshProviderCreditBalances(db, env, NOW, { reader: racing }),
			).resolves.toMatchObject({ refreshed: 1, conflicts: 1 });
			const [latest] = await listRunnerPolicyRevisions(db, "org", 1);
			expect(latest!.revision).toBe(3);
			expect(latest!.policy.machineWriteMode).toBe("off");
			expect(latest!.policy.providers![ID]!.creditPool!.balance).toMatchObject({
				asOf: COVERED,
				remainingUsd: 2_800,
			});
		} finally {
			await close();
		}
	});

	it("keeps the last balance and reports the failure when AWS cannot be read", async () => {
		const { db, close } = await fixture();
		try {
			const failing = reader({
				readCredits: async () => {
					throw new Error(
						"AWS AWSBilling.GetCredits failed: HTTP 400 AccessDeniedException",
					);
				},
			});
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			await expect(
				refreshProviderCreditBalances(db, env, NOW, { reader: failing }),
			).rejects.toThrow("last balances kept");
			const logged = warn.mock.calls.map(([line]) => String(line));
			warn.mockRestore();
			expect(logged.join("\n")).not.toContain("AccessDenied");
			expect(JSON.parse(logged[0]!)).toMatchObject({
				event: "provider_credit_refresh.failed",
				reason: "the credit balance read threw",
				exception: { type: "Error" },
			});
			const [latest] = await listRunnerPolicyRevisions(db, "org", 1);
			expect(latest!.revision).toBe(1);
		} finally {
			await close();
		}
	});
});
