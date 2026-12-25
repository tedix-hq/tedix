import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import {
	appendRunnerPolicyRevision,
	listRunnerPolicyRevisions,
} from "@tedix/db/queries/runner-policy";
import type { BedrockUsageReader } from "../lib/aws-bedrock-usage";
import {
	refreshProviderCreditBalances,
	refreshAzurePool,
} from "./provider-credit-refresh";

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

async function fixture(initial = policy) {
	const { db, engine, close } = await createMigratedPostgres();
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example')",
	);
	await appendRunnerPolicyRevision(db, {
		organizationId: "org",
		expectedRevision: 0,
		policy: initial,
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
	it.each([
		[60, 80, "USD", 25],
		[94.123, 94.13, "EUR", -25],
	])(
		"reads only the bound Azure profile and reconciles $%d with prior spend",
		async (billed, expected, billingCurrency, pending) => {
			const providerId = "opencode/azure";
			const pool = {
				originalUsd: 1000,
				expiresAt: "2027-06-01T00:00:00.000Z",
				budget: { period: "week" as const, usd: 150 },
				balance: {
					asOf: "2026-12-16T06:00:00.000Z",
					remainingUsd: 850,
					windowSpentUsd: 80,
				},
			};
			const binding = {
				organizationId: "org",
				providerId,
				originalUsd: pool.originalUsd,
				expiresAt: pool.expiresAt,
				tenantId: "11111111-1111-4111-8111-111111111111",
				clientId: "22222222-2222-4222-8222-222222222222",
				billingAccountId: "1234:5678",
				billingProfileId: "example",
			};
			const { db, close } = await fixture({
				...policy,
				providers: {
					[providerId]: {
						...policy.providers![ID]!,
						name: "Azure",
						billing: "Azure credits",
						creditPool: pool,
					},
				},
			});
			const usd = (value: number) => ({ value, currency: "USD" });
			let expectedEnd = NOW;
			let partial = true;
			let measure = "PreTaxCost";
			const request = vi.fn(async (url: string, init: RequestInit) => {
				// Workers rejects "error". Following a redirect could disclose credentials.
				expect(init.redirect).toBe("manual");
				if (url.startsWith("https://login.microsoftonline.com/")) {
					const form = init.body as URLSearchParams;
					expect(form.get("client_assertion")).toBe("worker-assertion");
					expect(form.has("client_secret")).toBe(false);
					return Response.json({ access_token: "fixture" });
				}
				expect(url).toContain(
					"billingAccounts/1234:5678/billingProfiles/example/providers/",
				);
				if (url.includes("balanceSummary"))
					return Response.json({
						properties: {
							creditCurrency: "USD",
							billingCurrency,
							pendingEligibleCharges: usd(pending),
							balanceSummary: {
								currentBalance: usd(800),
								estimatedBalance: usd(810),
							},
						},
					});
				const query = JSON.parse(String(init.body));
				expect(query.dataset.aggregation.totalCost.name).toBe("CostUSD");
				expect(query.timePeriod).toEqual({
					from: "2026-12-14T00:00:00.000Z",
					to: expectedEnd.toISOString(),
				});
				return Response.json({
					properties: {
						nextLink: partial ? "more" : null,
						columns: [{ name: "Currency" }, { name: measure }],
						rows: [[billingCurrency, billed]],
					},
				});
			});
			vi.stubGlobal("fetch", request);
			try {
				const refresh = (organizationId: string) =>
					refreshProviderCreditBalances(
						db,
						{
							...env,
							AZURE_BILLING_OIDC: { getToken: async () => "worker-assertion" },
							AZURE_CREDIT_PROFILES: JSON.stringify([
								{ ...binding, organizationId },
							]),
						},
						NOW,
					);
				await expect(refresh("other")).resolves.toMatchObject({
					unsupported: 1,
				});
				expect(request).not.toHaveBeenCalled();
				await expect(refresh("org")).rejects.toThrow("last balances kept");
				partial = false;
				await expect(refresh("org")).rejects.toThrow("last balances kept");
				measure = "CostUSD";
				await expect(refresh("org")).resolves.toMatchObject({ refreshed: 1 });
				const [latest] = await listRunnerPolicyRevisions(db, "org", 1);
				expect(latest!.revision).toBe(2);
				const config = {
					AZURE_BILLING_OIDC: { getToken: async () => "worker-assertion" },
					AZURE_CREDIT_PROFILES: JSON.stringify([
						{ ...binding, organizationId: "org" },
					]),
				};
				const next = new Date(NOW.getTime() + 60000);
				expectedEnd = next;
				await expect(
					refreshAzurePool(db, config, "org", "other", "owner", next),
				).resolves.toEqual({ refreshed: false });
				await expect(
					refreshAzurePool(db, config, "org", providerId, "owner", next),
				).resolves.toEqual({ refreshed: true });
				const [manual] = await listRunnerPolicyRevisions(db, "org", 1);
				expect(
					manual?.policy.providers?.[providerId]?.creditPool?.balance?.asOf,
				).toBe(next.toISOString());
				expect(latest!.policy.providers![providerId]!.creditPool).toEqual({
					...pool,
					balance: {
						asOf: NOW.toISOString(),
						remainingUsd: 775,
						windowSpentUsd: expected,
						// Azure's own figure, never raised by the cautious floor.
						reportedSpentUsd: Math.ceil(billed * 100) / 100,
					},
				});
			} finally {
				vi.unstubAllGlobals();
				await close();
			}
		},
	);

	it("rejects stale and future AWS coverage before reading credits", async () => {
		const { db, close } = await fixture();
		const readCredits = vi.fn();
		try {
			for (const delta of [-7_200_001, 1]) {
				mocks.cursor.mockResolvedValue({
					lastLogCreatedAt: new Date(NOW.getTime() + delta).toISOString(),
				});
				await expect(
					refreshProviderCreditBalances(db, env, NOW, {
						reader: reader({ readCredits }),
					}),
				).rejects.toThrow("last balances kept");
			}
			expect(readCredits).not.toHaveBeenCalled();
		} finally {
			await close();
		}
	});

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
