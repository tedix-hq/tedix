import type { DbClient } from "@tedix/db/client";
import { upsertCloudflareDailyCost } from "@tedix/db/queries/billing/cloudflare-costs";
import { recordBillingProviderReconciliation } from "@tedix/db/queries/billing/provider-reconciliation";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ingestCloudflareBillableUsage } from "./cloudflare-billable-usage";
import {
	CloudflareBillableUsageError,
	fetchBillableUsage,
} from "./cloudflare-billable-usage-api";
vi.mock("@tedix/db/queries/billing/provider-reconciliation", () => ({
	recordBillingProviderReconciliation: vi.fn(),
}));

vi.mock("@tedix/db/queries/billing/cloudflare-costs", () => ({
	upsertCloudflareDailyCost: vi.fn(),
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

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("fetchBillableUsage", () => {
	it.each([
		["[]", "non_object", []],
		["<html>", "invalid_json", []],
		[
			JSON.stringify({
				success: false,
				errors: [{ code: 10000, message: "Authentication error" }],
				result: null,
			}),
			"api_failure",
			[10000],
		],
	])("classifies HTTP 200 failure for %s", async (body, reason, apiCodes) => {
		vi.stubGlobal("fetch", async () => new Response(body));

		const { from, to } = options;
		const result = fetchBillableUsage(env, { from, to });

		await expect(result).rejects.toBeInstanceOf(CloudflareBillableUsageError);
		await expect(result).rejects.toMatchObject({
			status: 200,
			reason,
			apiCodes,
		});
	});
});

describe("cloudflare billable usage ingestion", () => {
	it("never converts a non-USD currency into the USD-micro ledger", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json({
				success: true,
				result: [
					{
						BillingCurrency: "EUR",
						ChargePeriodStart: "2026-08-01T00:00:00Z",
						ChargePeriodEnd: "2026-08-01T23:59:59Z",
						ServiceName: "Workers AI",
						ServiceFamilyName: "Workers AI",
						ContractedCost: 1.5,
					},
				],
			}),
		);

		const result = await ingestCloudflareBillableUsage(db, env, options);

		expect(result.failure).toContain("non-usd-currency:EUR");
		expect(upsertCloudflareDailyCost).not.toHaveBeenCalled();
		expect(recordBillingProviderReconciliation).not.toHaveBeenCalled();
	});

	it("reports an HTTP failure instead of reading it as zero spend", async () => {
		vi.stubGlobal(
			"fetch",
			async () => new Response("forbidden", { status: 403 }),
		);

		const result = await ingestCloudflareBillableUsage(db, env, options);

		expect(result.failure).toMatch(/403/);
	});

	it("aborts a stalled billing API request and reports failure", async () => {
		let signal: AbortSignal | null | undefined;
		vi.stubGlobal(
			"fetch",
			(_url: string, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					signal = init?.signal;
					signal?.addEventListener("abort", () => reject(signal?.reason));
				}),
		);

		const result = await ingestCloudflareBillableUsage(db, env, {
			...options,
			fetchTimeoutMs: 50,
		});

		expect(signal?.aborted).toBe(true);
		expect(result.failure).toBeTruthy();
	}, 2_000);

	it("treats an empty window as a broken window, not as zero spend", async () => {
		// A window starting after the billing period starts can return no rows.
		vi.stubGlobal("fetch", async () =>
			Response.json({ success: true, result: [] }),
		);

		const result = await ingestCloudflareBillableUsage(db, env, options);

		expect(result.failure).toBeTruthy();
	});
});
