import type { DbClient } from "@tedix/db/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ingestCloudflareBillableUsage } from "./cloudflare-billable-usage";
import {
	CloudflareBillableUsageError,
	fetchBillableUsage,
} from "./cloudflare-billable-usage-api";
import type { BillableUsageRow } from "./cloudflare-billable-usage-rows";

const recordBillingProviderReconciliation = vi.hoisted(() =>
	vi.fn(() => Promise.resolve({ id: "rec" })),
);
vi.mock("@tedix/db/queries/billing/provider-reconciliation", () => ({
	recordBillingProviderReconciliation,
}));

vi.mock("@tedix/db/queries/billing/cloudflare-costs", () => ({
	upsertCloudflareDailyCost: vi.fn(() => Promise.resolve()),
}));
vi.mock("./dynamic-worker-cost-allocation", () => ({
	allocateDynamicWorkerCostForPeriod: vi.fn(),
}));

const db = {} as DbClient;
const env = {
	CF_ACCOUNT_ID: "acct-1",
	CF_BILLING_TOKEN: "tok-1",
};
const options = {
	from: "2026-07-27",
	to: "2026-08-03",
	now: "2026-08-03T02:00:00.000Z",
};

function respondWith(rows: BillableUsageRow[], init?: { status?: number }) {
	return vi.fn(() =>
		Promise.resolve(
			new Response(JSON.stringify({ success: true, result: rows }), {
				status: init?.status ?? 200,
				headers: { "content-type": "application/json" },
			}),
		),
	);
}

function workersAiRow(
	overrides: Partial<BillableUsageRow> = {},
): BillableUsageRow {
	return {
		BillingCurrency: "USD",
		ChargePeriodStart: "2026-08-01T00:00:00Z",
		ChargePeriodEnd: "2026-08-01T23:59:59Z",
		ServiceName: "Workers AI",
		ServiceFamilyName: "Workers AI",
		ContractedCost: 1.5,
		...overrides,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	recordBillingProviderReconciliation.mockClear();
});

describe("fetchBillableUsage", () => {
	it.each([
		["null", "non_object", "returned a non-object body (HTTP 200)", []],
		["[]", "non_object", "returned a non-object body (HTTP 200)", []],
		[
			"<html>",
			"invalid_json",
			"returned a body that is not JSON (HTTP 200)",
			[],
		],
		[
			JSON.stringify({
				success: false,
				errors: [{ code: 10000, message: "Authentication error" }],
				result: null,
			}),
			"api_failure",
			'reported failure: [{"code":10000,"message":"Authentication error"}]',
			[10000],
		],
	])(
		"names why an HTTP 200 body %s failed",
		async (body, reason, message, apiCodes) => {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => new Response(body, { status: 200 })),
			);

			const { from, to } = options;
			const result = fetchBillableUsage(env, { from, to });

			await expect(result).rejects.toBeInstanceOf(CloudflareBillableUsageError);
			await expect(result).rejects.toMatchObject({
				message: `Cloudflare billable-usage ${message}`,
				status: 200,
				reason,
				apiCodes,
			});
		},
	);
});

describe("cloudflare billable usage ingestion", () => {
	it("never converts a non-USD currency into the USD-micro ledger", async () => {
		vi.stubGlobal(
			"fetch",
			respondWith([workersAiRow({ BillingCurrency: "EUR" })]),
		);

		const result = await ingestCloudflareBillableUsage(db, env, options);

		expect(result.reconciled).toBe(0);
		expect(result.workersAiCostMicros).toBe(0);
		expect(result.skipped["non-usd-currency:EUR"]).toBe(1);
		expect(recordBillingProviderReconciliation).not.toHaveBeenCalled();
	});

	it("reports an HTTP failure instead of reading it as zero spend", async () => {
		// A silent zero is the exact shape that once hid a dead Gateway cursor.
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(new Response("forbidden", { status: 403 }))),
		);

		const result = await ingestCloudflareBillableUsage(db, env, options);

		expect(result.failure).toMatch(/403/);
		expect(result.reconciled).toBe(0);
		expect(recordBillingProviderReconciliation).not.toHaveBeenCalled();
	});

	it("returns a failure when the billing API hangs past the timeout", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init?: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () =>
							reject(init.signal?.reason),
						);
					}),
			),
		);

		const started = Date.now();
		const result = await ingestCloudflareBillableUsage(db, env, {
			...options,
			fetchTimeoutMs: 50,
		});

		expect(Date.now() - started).toBeLessThan(2_000);
		expect(result.failure).toBeTruthy();
		expect(result.reconciled).toBe(0);
		expect(recordBillingProviderReconciliation).not.toHaveBeenCalled();
	});

	it("treats an empty window as a broken window, not as zero spend", async () => {
		// The failure this encodes: a 7-day lookback returned `success: true`
		// with zero rows for most of every month, because the API keys on the
		// billing period start rather than filtering daily rows, so it read as
		// "Cloudflare billed nothing". An account that bills daily cannot legitimately return none.
		vi.stubGlobal("fetch", respondWith([]));

		const result = await ingestCloudflareBillableUsage(db, env, options);

		expect(result.rowsFetched).toBe(0);
		expect(result.reconciled).toBe(0);
		expect(result.failure).toContain("ZERO billable-usage rows");
	});
});
