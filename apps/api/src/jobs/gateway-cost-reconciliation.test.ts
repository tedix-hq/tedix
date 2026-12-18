import type { DbQueryClient } from "@tedix/db/query-client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	AiGatewayLogRow,
	GATEWAY_LOG_PAGE_TIMEOUT_MS,
} from "./gateway-log-client";
import {
	buildReconciliationRows,
	reconcileGatewayCostDay,
	runGatewayCostReconciliationTick,
} from "./gateway-cost-reconciliation";

const sumLedgerCostByProviderModel = vi.hoisted(() => vi.fn());
const getGatewayLedgerCharges = vi.hoisted(() => vi.fn());
const replaceGatewayReconciliationDay = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/billing/gateway-reconciliation", () => ({
	sumLedgerCostByProviderModel,
	getGatewayLedgerCharges,
	replaceGatewayReconciliationDay,
}));
const GATEWAY = "example-llm";
const db = {} as DbQueryClient;
const env = { CF_ACCOUNT_ID: "acct-1", CF_AI_GATEWAY_TOKEN: "tok-1" };
const params = {
	day: "2026-11-18",
	gatewayId: GATEWAY,
	now: "2026-11-19T02:00:00.000Z",
};
function log(
	id: string,
	patch: Partial<AiGatewayLogRow> = {},
): AiGatewayLogRow {
	return {
		id,
		created_at: "2026-11-18T00:00:00.000Z",
		provider: "azure-openai",
		model: "gpt-6.1-sol",
		success: true,
		cached: false,
		cost: 0.30823,
		tokens_in: 151343,
		tokens_out: 428,
		usage_metadata: {
			input_tokens: 151343,
			input_cached_tokens: 12597,
			output_tokens: 428,
		},
		...patch,
	};
}
function response(result: AiGatewayLogRow[], info = {}) {
	return new Response(
		JSON.stringify({ success: true, result, result_info: info }),
	);
}
afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("call coverage", () => {
	it("counts actual misses, unknown cost, and per-call token mismatches without cancellation", () => {
		const rows = buildReconciliationRows({
			...params,
			computedAt: params.now,
			ledger: [],
			gateway: [
				log("missing", { cost: 1.1 }),
				log("missing", { cost: 1.1 }),
				log("unpriced", { cost: null }),
				log("mismatch1"),
				log("mismatch2"),
				log("unknown", { tokens_in: null, usage_metadata: null }),
				log("failed", { success: false }),
				log("response-cache", { cached: true }),
			],
			charges: [
				{ gatewayLogId: "mismatch1", inputTokens: 151342, outputTokens: 428 },
				{ gatewayLogId: "mismatch2", inputTokens: 151344, outputTokens: 428 },
				{ gatewayLogId: "unknown", inputTokens: 0, outputTokens: 428 },
			],
		});
		expect(rows.find((r) => r.model === "")).toMatchObject({
			status: "drift",
			coverage: {
				missingCallCount: 2,
				missingCostMicros: 1100000,
				missingUnpricedCallCount: 1,
				tokenCheckedCallCount: 2,
				tokenMismatchCallCount: 2,
				tokenUnknownCallCount: 1,
			},
		});
	});
	it("labels a model with ledger charges and no Gateway logs ledger_only", () => {
		const rows = buildReconciliationRows({
			...params,
			computedAt: params.now,
			ledger: [
				{
					provider: "azure-openai",
					model: "gpt-6.1-sol",
					costMicros: 5_000_000,
					rowCount: 1,
				},
			],
			gateway: [],
			charges: [],
		});
		expect(rows.find((r) => r.model !== "")).toMatchObject({
			status: "ledger_only",
			ledgerRowCount: 1,
			gatewayRequestCount: 0,
		});
	});
});

describe("reconcileGatewayCostDay", () => {
	it("preserves the previous row when a later page fails", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValueOnce(
					response(Array.from({ length: 50 }, (_, i) => log(String(i)))),
				)
				.mockResolvedValueOnce(new Response("denied", { status: 403 })),
		);
		await expect(reconcileGatewayCostDay(db, env, params)).rejects.toThrow(
			"HTTP 403",
		);
		expect(replaceGatewayReconciliationDay).not.toHaveBeenCalled();
	});
	it("fails within the page timeout when a page hangs", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout");
		timeout.mockImplementation(() => AbortSignal.abort(new Error("timed out")));
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) => {
						init.signal?.addEventListener("abort", () =>
							reject(init.signal?.reason),
						);
						if (init.signal?.aborted) reject(init.signal.reason);
					}),
			),
		);
		await expect(reconcileGatewayCostDay(db, env, params)).rejects.toThrow(
			"timed out",
		);
		expect(timeout).toHaveBeenCalledWith(GATEWAY_LOG_PAGE_TIMEOUT_MS);
		expect(replaceGatewayReconciliationDay).not.toHaveBeenCalled();
		timeout.mockRestore();
	});
	it.each([
		{ success: false, result: [] },
		{ success: true, result: [], result_info: { truncated: true } },
		{ success: true, result: [log("one")], result_info: { total_count: 2 } },
		{
			success: true,
			result: [log("tomorrow", { created_at: "2026-11-19T00:00:00Z" })],
		},
	])(
		"does not persist incomplete or out-of-day responses: %j",
		async (body) => {
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(new Response(JSON.stringify(body))),
			);
			await expect(reconcileGatewayCostDay(db, env, params)).rejects.toThrow();
			expect(replaceGatewayReconciliationDay).not.toHaveBeenCalled();
		},
	);
});

describe("runGatewayCostReconciliationTick", () => {
	it("does nothing outside managed billing settlement", async () => {
		await expect(
			runGatewayCostReconciliationTick(
				{ TEDIX_BILLING_SETTLEMENT_MODE: "external" },
				Date.parse("2026-11-19T02:00:00.000Z"),
			),
		).resolves.toEqual({});
	});
});
