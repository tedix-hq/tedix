import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const billingMocks = vi.hoisted(() => ({
	recordWalletUsageCharge: vi.fn(),
	recordBillingProviderUsage: vi.fn(),
	recordBillingUsageQuarantines: vi.fn(),
	claimStripeMeterOutbox: vi.fn(),
	markStripeMeterOutboxFailed: vi.fn(),
	markStripeMeterOutboxSent: vi.fn(),
	getStripe: vi.fn(),
	sendOpsAlert: vi.fn(),
}));

vi.mock("@tedix/db/queries/billing/meter-outbox", () => ({
	claimStripeMeterOutbox: billingMocks.claimStripeMeterOutbox,
	markStripeMeterOutboxFailed: billingMocks.markStripeMeterOutboxFailed,
	markStripeMeterOutboxSent: billingMocks.markStripeMeterOutboxSent,
	STRIPE_METER_OUTBOX_MAX_ATTEMPTS: 20,
}));
vi.mock("../lib/stripe", () => ({ getStripe: billingMocks.getStripe }));
vi.mock("../lib/ops-alert-egress", () => ({
	sendOpsAlert: billingMocks.sendOpsAlert,
}));
vi.mock("@tedix/db/queries/billing/provider-usage", () => ({
	recordBillingProviderUsage: billingMocks.recordBillingProviderUsage,
}));
vi.mock("@tedix/db/queries/billing/usage-quarantines", () => ({
	recordBillingUsageQuarantines: billingMocks.recordBillingUsageQuarantines,
}));
vi.mock("@tedix/db/queries/billing/settlement", () => ({
	recordWalletUsageCharge: billingMocks.recordWalletUsageCharge,
}));
const storageMocks = vi.hoisted(() => ({
	results: [] as Array<Array<{ call: unknown }>>,
	commitScan: vi.fn(async () => true),
}));
const nextStorageCalls = () =>
	(storageMocks.results.shift() ?? []).map((row) => row.call);
vi.mock("@tedix/db/queries/unsettled-gateway-calls", () => ({
	scanUnsettledBillableGatewayCalls: async () => ({
		mode: "incremental",
		expected: { afterRowid: 0, fullSweepAt: "2026-07-27T00:00:00.000Z" },
		limit: 500,
		throughRowid: 0,
		moreAbove: false,
		calls: nextStorageCalls().map((call, i) => ({ rowid: i + 1, call })),
	}),
	commitUnsettledBillableGatewayScan: storageMocks.commitScan,
}));
vi.mock("@tedix/db/queries/unrecorded-provider-usage", () => ({
	listUnrecordedProviderUsageCalls: async () => nextStorageCalls(),
}));

import {
	drainStripeMeterOutbox,
	settleUnbilledGatewayCosts,
} from "./billing-metering";

describe("drainStripeMeterOutbox", () => {
	it("pages operators when a Stripe meter row dead-letters", async () => {
		billingMocks.claimStripeMeterOutbox.mockResolvedValue([
			{
				id: "outbox-dead",
				eventName: "tedix_tokens",
				idempotencyKey: "meter-key",
				stripeCustomerId: "customer-hidden",
				quantity: 10,
				attemptCount: 19,
			},
		]);
		billingMocks.getStripe.mockResolvedValue({
			billing: {
				meterEvents: {
					create: vi.fn().mockRejectedValue(new Error("provider detail")),
				},
			},
		});
		billingMocks.sendOpsAlert.mockResolvedValue({
			emailed: true,
			webhookPosted: false,
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(
			drainStripeMeterOutbox({} as never, "sk_test", "test", {
				HEALTH_ALERT_EMAIL: "ops@example.com",
			} as CloudflareEnv),
		).resolves.toEqual({ claimed: 1, sent: 0, failed: 1 });
		expect(billingMocks.markStripeMeterOutboxFailed).toHaveBeenCalledOnce();
		expect(billingMocks.sendOpsAlert).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				subject: expect.stringContaining("dead-lettered"),
				text: expect.not.stringContaining("customer-hidden"),
			}),
		);
		error.mockRestore();
	});
});

function call(gatewayLogId: string, billingReservationId: string | null) {
	return {
		gatewayLogId,
		costBasis: "governed_estimate",
		rateVersionId: "rate",
		executionId: "execution",
		rawReportedCostUsd: null,
		costReason: null,
		gatewayId: "test-llm-gateway",
		snapshotAt: "2026-07-27T12:00:00.000Z",
		orgId: "org-1",
		tediId: null,
		billingReservationId,
		provider: "azure-openai",
		providerResource: "tedix-resource",
		deployment: "gpt-5.6-terra",
		model: "gpt-5.6-terra",
		source: "cron:test",
		sessionType: "tedi",
		inputTokens: 100,
		outputTokens: 10,
		totalTokens: 110,
		estimatedCostUsd: 0.001,
		dataQuality: "ok",
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		runId: null,
		workItemId: null,
		success: true,
	};
}

/** Queue each queue read's result in call order: unsettled, then provider units. */
function fakeDb(
	...queryResults: Array<Array<{ call: ReturnType<typeof call> }>>
) {
	storageMocks.results = [...queryResults];
	return {};
}

/** A wallet that knows every hold except ids starting with `missing`. */
const wallet = {
	wallet: vi.fn(async (_org: string, _route: string, body: unknown) =>
		(body as { holdId: string }).holdId.startsWith("missing")
			? { found: false }
			: {
					found: true,
					credits: 3,
					periodStart: "2026-11-01T00:00:00.000Z",
					periodEnd: "2026-12-01T00:00:00.000Z",
				},
	),
};

describe("settleUnbilledGatewayCosts", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		billingMocks.recordBillingUsageQuarantines.mockImplementation(
			async (_db, rows: unknown[]) => rows.length,
		);
	});

	it("quarantines a Postgres foreign key violation reported on cause", async () => {
		billingMocks.recordWalletUsageCharge.mockRejectedValueOnce(
			new Error("Failed query: insert into billing_usage_charges", {
				cause: Object.assign(
					new Error(
						'insert or update on table "billing_usage_charges" violates foreign key constraint "billing_usage_charges_period_fk"',
					),
					{ code: "23503" },
				),
			}),
		);
		const result = await settleUnbilledGatewayCosts(
			fakeDb([{ call: call("gateway-fk", "hold-fk") }], []) as never,
			wallet,
		);
		expect(result).toMatchObject({ failed: 0, quarantined: 1, settled: 0 });
		expect(storageMocks.commitScan).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({ failedRowids: [] }),
		);
		expect(
			billingMocks.recordBillingUsageQuarantines.mock.calls[0]?.[1],
		).toEqual([
			expect.objectContaining({
				gatewayLogId: "gateway-fk",
				reason: "invalid_attribution",
			}),
		]);
	});
	it("keeps settling and retries the failed row when a quarantine write rejects", async () => {
		billingMocks.recordBillingUsageQuarantines.mockRejectedValueOnce(
			new Error("quarantine write unavailable"),
		);

		const result = await settleUnbilledGatewayCosts(
			fakeDb(
				[
					{ call: call("gateway-invalid", "missing-hold") },
					{ call: call("gateway-ok", "hold-ok") },
				],
				[],
			) as never,
			wallet,
		);

		expect(result).toMatchObject({
			settled: 1,
			failed: 1,
			quarantined: 0,
			errorSummaries: [{ signature: "quarantine write unavailable", count: 1 }],
		});
		expect(
			billingMocks.recordWalletUsageCharge,
		).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({ gatewayLogId: "gateway-ok" }),
		);
		expect(storageMocks.commitScan).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({ failedRowids: [1] }),
		);
	});
	it("charges wallet holds and quarantines a hold the wallet does not know", async () => {
		const result = await settleUnbilledGatewayCosts(
			fakeDb(
				[
					{ call: call("gateway-wallet", "wallet-hold") },
					{ call: call("gateway-unknown", "missing-hold") },
				],
				[],
			) as never,
			wallet,
		);
		expect(result).toMatchObject({ settled: 1, quarantined: 1, failed: 0 });
		expect(
			billingMocks.recordWalletUsageCharge,
		).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				holdId: "wallet-hold",
				gatewayLogId: "gateway-wallet",
				credits: 3,
				periodStart: "2026-11-01T00:00:00.000Z",
			}),
		);
		expect(
			billingMocks.recordBillingUsageQuarantines.mock.calls[0]?.[1],
		).toEqual([
			expect.objectContaining({
				gatewayLogId: "gateway-unknown",
				reason: "invalid_attribution",
			}),
		]);
	});
	it("holds the watermark only for transient failures and aggregates their logs", async () => {
		billingMocks.recordWalletUsageCharge
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(new Error("D1_ERROR: network unavailable"))
			.mockRejectedValueOnce(new Error("D1_ERROR: network unavailable"));
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		const result = await settleUnbilledGatewayCosts(
			fakeDb(
				[
					{ call: call("gateway-ok", "hold-ok") },
					{ call: call("gateway-invalid", "missing-hold") },
					{ call: call("gateway-transient-1", "hold-transient-1") },
					{ call: call("gateway-transient-2", "hold-transient-2") },
				],
				[],
			) as never,
			wallet,
		);

		expect(result).toEqual({
			settled: 1,
			failed: 2,
			quarantined: 1,
			providerUsageRecorded: 0,
			remainingAtLeast: 0,
			errorSummaries: [
				{ signature: "D1_ERROR: network unavailable", count: 2 },
			],
		});
		expect(storageMocks.commitScan).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ mode: "incremental" }),
			expect.objectContaining({ failedRowids: [3, 4] }),
		);
		error.mockRestore();
	});
});

describe("unpriced gateway settlement holds", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		billingMocks.recordBillingUsageQuarantines.mockImplementation(
			async (_db, rows: unknown[]) => rows.length,
		);
	});
	const units = {
		usageKind: "voice_tts",
		usageUnit: "characters",
		usageQuantity: 42,
	};
	it.each([false, true])(
		"holds unsafe observations before writing (provider units=%s)",
		async (providerUnits) => {
			const unsafe = [
				{ dataQuality: "quarantined_no_pricing", estimatedCostUsd: 0 },
				{ dataQuality: "quarantined_failed", estimatedCostUsd: 1 },
				{ estimatedCostUsd: -1 },
				{ estimatedCostUsd: Number.NaN },
				{ estimatedCostUsd: Number.POSITIVE_INFINITY },
				{ estimatedCostUsd: Number.MAX_VALUE },
				{ estimatedCostUsd: null },
				{ estimatedCostUsd: "0" },
				{
					model: "unknown-model",
					costBasis: "unknown",
					rateVersionId: null,
					provider: "azure-openai",
					estimatedCostUsd: 0,
				},
			].map((overrides, i) => ({
				call: {
					...call(`held-${i}`, "reservation-held"),
					...(providerUnits ? units : {}),
					...overrides,
				},
			}));
			const valid = {
				call: {
					...call("valid-zero", "reservation-valid"),
					provider: "workers-ai",
					estimatedCostUsd: 0,
					...(providerUnits ? units : {}),
				},
			};
			const db = providerUnits
				? fakeDb([], [...unsafe, valid] as never)
				: fakeDb([...unsafe, valid] as never, []);
			const result = await settleUnbilledGatewayCosts(db as never, wallet);
			expect(result.quarantined).toBe(unsafe.length);
			expect(result.failed).toBe(0);
			const writer = providerUnits
				? billingMocks.recordBillingProviderUsage
				: billingMocks.recordWalletUsageCharge;
			const other = providerUnits
				? billingMocks.recordWalletUsageCharge
				: billingMocks.recordBillingProviderUsage;
			expect(writer).toHaveBeenCalledExactlyOnceWith(
				expect.anything(),
				expect.objectContaining({
					gatewayLogId: "valid-zero",
					providerCostMicros: 0,
				}),
			);
			expect(other).not.toHaveBeenCalled();
			for (const [, rows] of billingMocks.recordBillingUsageQuarantines.mock
				.calls) {
				expect(rows[0]).toMatchObject({
					reason: "unpriced_usage",
					metadata: { billingReservationId: "reservation-held" },
				});
			}
		},
	);
	it.each([false, true])(
		"retries a failed durable hold without unsafe writes (provider units=%s)",
		async (providerUnits) => {
			billingMocks.recordBillingUsageQuarantines.mockRejectedValueOnce(
				new Error("D1_ERROR: unavailable"),
			);
			const held = {
				call: {
					...call("held", "reservation-held"),
					dataQuality: "quarantined_no_pricing",
					...(providerUnits ? units : {}),
				},
			};
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				const first = await settleUnbilledGatewayCosts(
					(providerUnits ? fakeDb([], [held]) : fakeDb([held], [])) as never,
					wallet,
				);
				expect(first).toMatchObject({
					failed: 1,
					quarantined: 0,
					settled: 0,
					providerUsageRecorded: 0,
				});
				const retry = await settleUnbilledGatewayCosts(
					(providerUnits ? fakeDb([], [held]) : fakeDb([held], [])) as never,
					wallet,
				);
				expect(retry).toMatchObject({ failed: 0, quarantined: 1 });
				expect(billingMocks.recordWalletUsageCharge).not.toHaveBeenCalled();
				expect(billingMocks.recordBillingProviderUsage).not.toHaveBeenCalled();
			} finally {
				error.mockRestore();
			}
		},
	);
});
