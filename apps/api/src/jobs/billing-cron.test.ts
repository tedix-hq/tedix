import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	reservations: vi.fn(),
	periods: vi.fn(),
	ingest: vi.fn(),
	settle: vi.fn(),
	listMeterAccounts: vi.fn(),
	outbox: vi.fn(),
	stripe: vi.fn(),
	config: vi.fn(),
	health: vi.fn(),
	freshness: vi.fn(),
	notices: vi.fn(),
	providerNotices: vi.fn(),
	bedrockMeter: vi.fn(),
	readDailyServiceCost: vi.fn(),
}));
vi.mock("@tedix/db/client", () => ({
	createDbClient: (binding: unknown) => binding,
}));
vi.mock("@tedix/db/queries/billing/reservations", () => ({
	expireBillingReservations: mocks.reservations,
}));
vi.mock("@tedix/db/queries/billing/reservation-reads", () => ({
	getBillingReservationFreshness: async () => ({
		maxCreatedAt: null,
	}),
}));
vi.mock("@tedix/db/queries/billing/billing-periods", () => ({
	rollBillingPeriods: mocks.periods,
}));
vi.mock("@tedix/db/queries/billing/meters", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/meters")
	>()),
	listBillingAccountsForMeterSettlement: mocks.listMeterAccounts,
}));
vi.mock("@tedix/db/queries/tedi-usage-spend", () => ({
	getCostLedgerFreshness: async () => ({ maxSnapshotAt: null }),
}));
vi.mock("./gateway-cost-ingestion", () => ({
	ingestGatewayLogCosts: mocks.ingest,
}));
vi.mock("./bedrock-usage-meter", () => ({
	runBedrockUsageMeter: mocks.bedrockMeter,
}));
vi.mock("../lib/bedrock-meter-config", () => ({
	loadBedrockUsageMeterPolicy: async () => ({
		accounts: [{ accountId: "111122223333" }],
	}),
}));
vi.mock("./bedrock-meter-env", () => ({
	bedrockUsageReaderFromEnv: () => ({
		readDailyServiceCost: mocks.readDailyServiceCost,
	}),
}));
vi.mock("./gateway-cost-settlement", () => ({
	settleUnbilledGatewayCosts: mocks.settle,
}));
vi.mock("./stripe-meter-outbox", () => ({
	drainStripeMeterOutbox: mocks.outbox,
}));
vi.mock("../lib/stripe-environment", () => ({
	resolveStripeEnvironment: mocks.stripe,
	getStripeEnvironmentConfig: mocks.config,
}));
vi.mock("../lib/cloudflare-credential-health", () => ({
	reconcileCloudflareCredentialFinding: mocks.health,
}));
vi.mock("../lib/billing-metering-health", () => ({
	reconcileBillingMeteringFreshness: mocks.freshness,
}));
vi.mock("./credit-notice-delivery", () => ({
	deliverCreditNotices: mocks.notices,
}));
vi.mock("./provider-spend-notices", () => ({
	deliverProviderSpendNotices: mocks.providerNotices,
}));
import { runBillingAndGatewayCostTick } from "./billing-cron";
beforeEach(() => {
	vi.clearAllMocks();
	mocks.ingest.mockResolvedValue([
		{ gatewayId: "gateway", ingested: 3, skipped: 0 },
	]);
	mocks.periods.mockResolvedValue({ renewed: 1, suspendedTrials: 0 });
	mocks.reservations.mockResolvedValue(0);
	mocks.settle.mockResolvedValue({
		settled: 1,
		failed: 0,
		quarantined: 0,
		remainingAtLeast: 0,
	});
	mocks.listMeterAccounts.mockResolvedValue([]);
	mocks.outbox.mockResolvedValue({ failed: 0 });
	mocks.notices.mockResolvedValue({ failed: 0 });
	mocks.stripe.mockReturnValue("live");
	mocks.config.mockReturnValue({ secretKey: "offline-fixture" });
	mocks.bedrockMeter.mockResolvedValue({ status: "not_configured" });
});
describe("billing tick outside managed settlement", () => {
	it("logs only exception topology for a Cost Explorer failure", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-10T06:00:00Z"));
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			mocks.bedrockMeter.mockResolvedValueOnce({ status: "metered" });
			mocks.readDailyServiceCost.mockRejectedValueOnce(
				new Error("private request ID", {
					cause: new TypeError("private ARN"),
				}),
			);
			await runBillingAndGatewayCostTick({
				DB: {},
				TEDIX_BILLING_SETTLEMENT_MODE: "external",
			} as unknown as CloudflareEnv);
			expect(log).toHaveBeenCalledWith({
				component: "api.billing-cron",
				event: "bedrock_cost_reconciliation",
				status: "reconciled",
				days: 0,
				failures: [
					{
						accountId: "111122223333",
						exception: { type: "Error", cause: { type: "TypeError" } },
					},
				],
			});
		} finally {
			log.mockRestore();
			vi.useRealTimers();
		}
	});
	it.each(["external", "disabled"])(
		"observes %s without any financial mutation",
		async (mode) => {
			const env = {
				DB: { owner: "tenant" },
				TEDIX_BILLING_SETTLEMENT_MODE: mode,
			} as unknown as CloudflareEnv;
			expect(await runBillingAndGatewayCostTick(env)).toMatchObject({
				gatewayRowsIngested: 3,
				periodsRenewed: 0,
			});
			expect(mocks.ingest).toHaveBeenCalledWith(env.DB, env);
			expect(mocks.providerNotices).toHaveBeenCalledWith(env.DB);
			expect(mocks.health).toHaveBeenCalledOnce();
			expect(mocks.freshness).toHaveBeenCalledOnce();
			for (const operation of [
				mocks.reservations,
				mocks.periods,
				mocks.settle,
				mocks.listMeterAccounts,
				mocks.outbox,
				mocks.stripe,
				mocks.config,
				mocks.notices,
			])
				expect(operation).not.toHaveBeenCalled();
		},
	);
});
