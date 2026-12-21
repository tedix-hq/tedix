import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { callWorkersAi } from "@tedix/workers-ai/transport";
import { providerDeploymentScope } from "@tedix/api-contract/schemas/provider-execution";
import type { ProviderExecutionAttemptRow } from "@tedix/db/schema/provider-executions";
import type { TediCallCost } from "@tedix/db/schema/tedi-usage";
import { kernelWorkersAiClient } from "../rpc/routers/kernel/workers-ai-client";
import { matchesGatewayExecution } from "./gateway-execution-match";
import { mapRowToCallCost } from "./gateway-provider-call-cost";
import { settleUnbilledGatewayCosts } from "./gateway-cost-settlement";

const mocks = vi.hoisted(() => ({
	authorize: vi.fn(),
	pending: vi.fn(),
	units: vi.fn(),
	settle: vi.fn(),
	quarantine: vi.fn(),
	providerUsage: vi.fn(),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("../services/runtime-entitlement-admission", () => ({
	authorizeRuntimeInference: mocks.authorize,
}));
vi.mock("@tedix/db/queries/unsettled-gateway-calls", () => ({
	scanUnsettledBillableGatewayCalls: async () => ({
		mode: "incremental",
		expected: null,
		limit: 500,
		throughRowid: 0,
		moreAbove: false,
		calls: ((await mocks.pending()) as TediCallCost[]).map((call, i) => ({
			rowid: i + 1,
			call,
		})),
	}),
	commitUnsettledBillableGatewayScan: async () => true,
}));
vi.mock("@tedix/db/queries/unrecorded-provider-usage", () => ({
	listUnrecordedProviderUsageCalls: mocks.units,
}));
vi.mock("@tedix/db/queries/billing/settlement", () => ({
	recordWalletUsageCharge: mocks.settle,
}));
vi.mock("@tedix/db/queries/billing/usage-quarantines", () => ({
	recordBillingUsageQuarantines: mocks.quarantine,
}));
vi.mock("@tedix/db/queries/billing/provider-usage", () => ({
	recordBillingProviderUsage: mocks.providerUsage,
}));

beforeEach(() => {
	vi.clearAllMocks();
	mocks.units.mockResolvedValue([]);
	mocks.settle.mockResolvedValue(undefined);
	mocks.quarantine.mockResolvedValue(1);
});

/** Real transport/encoder/mapper/settlement orchestration; provider and D1 boundaries are scripted. */
async function observe(cost: number | undefined) {
	const mode = "managed";
	let receipt!: ProviderExecutionAttemptRow;
	let captured!: Record<string, string>;
	mocks.authorize.mockImplementation(async ({ request }) => {
		const now = new Date().toISOString();
		receipt = {
			...request.execution,
			id: crypto.randomUUID(),
			organizationId: request.organizationId,
			tediId: request.tediId,
			source: request.source,
			runId: request.runId,
			workItemId: request.workItemId,
			traceId: request.traceId ?? null,
			idempotencyKey: request.idempotencyKey,
			settlementMode: mode,
			billingReservationId: "issued-reservation",
			authorizedAt: now,
			sendBefore: new Date(Date.now() + 600000).toISOString(),
			deploymentScope: providerDeploymentScope(request.execution),
		};
		return {
			allowed: true,
			settlementMode: mode,
			attributionVersion: 3,
			executionId: receipt.id,
			sendBefore: receipt.sendBefore,
			reservationId: receipt.billingReservationId,
			expiresAt: receipt.sendBefore,
			estimatedCredits: 1,
		};
	});
	const run = vi.fn(async (_model, _body, options) => {
		captured = options.gateway.metadata;
		return { response: "offline response" };
	});
	const env = {
		DB: {} as D1Database,
		TEDIX_BILLING_SETTLEMENT_MODE: mode,
		AI_GATEWAY_ACCOUNT_ID: "account",
		AI_GATEWAY_LLM_ID: "test-llm-gateway",
		AI: { run } as unknown as Ai,
	};
	await callWorkersAi(
		kernelWorkersAiClient(env, {
			organizationId: "org",
			runId: "run",
			workItemId: "work",
			executionId: "forged",
			billingReservationId: "forged-reservation",
		}),
		"@cf/test",
		{ messages: [{ role: "user", content: "offline fixture" }] },
	);
	expect(run).toHaveBeenCalledOnce();
	expect(receipt.transportKind).toBe("workers-ai-binding");
	const log = {
		id: crypto.randomUUID(),
		created_at: new Date().toISOString(),
		provider: "workers-ai",
		model: "@cf/test",
		success: true,
		cached: false,
		cost,
		tokens_in: 10,
		tokens_out: 2,
		metadata: captured,
	};
	return { receipt, log };
}
async function settleMapped(mapped: ReturnType<typeof mapRowToCallCost>) {
	mocks.pending.mockResolvedValue([mapped]);
	return settleUnbilledGatewayCosts({} as never, {
		wallet: async () => ({
			found: true,
			credits: 1,
			periodStart: "2026-11-01T00:00:00.000Z",
			periodEnd: "2026-12-01T00:00:00.000Z",
		}),
	});
}

describe("issued attribution from forced binding to settlement", () => {
	it.each([
		[0, 0],
		[0.000123, 123],
	])(
		"preserves issued identity and provider amount %s",
		async (cost, providerCostMicros) => {
			const { receipt, log } = await observe(cost);
			expect(
				matchesGatewayExecution(log, "test-llm-gateway", "account", receipt),
			).toBe(true);
			const mapped = mapRowToCallCost(log, "test-llm-gateway", {
				execution: receipt,
				costUsd: null,
				rateVersionId: null,
				reason: null,
			});
			expect(mapped).toMatchObject({
				tediId: null,
				executionId: receipt.id,
				estimatedCostUsd: cost,
				rawReportedCostUsd: cost,
				costBasis: "gateway_reported",
				dataQuality: "ok",
			});
			expect(await settleMapped(mapped)).toMatchObject({
				settled: 1,
				quarantined: 0,
			});
			expect(mocks.settle).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					organizationId: "org",
					holdId: "issued-reservation",
					providerCostMicros,
					metadata: expect.objectContaining({
						runId: "run",
						workItemId: "work",
					}),
				}),
			);
		},
	);
	it("holds a response with no cost evidence instead of settling zero", async () => {
		const { receipt, log } = await observe(undefined);
		const mapped = mapRowToCallCost(log, "test-llm-gateway", {
			execution: receipt,
			costUsd: null,
			rateVersionId: null,
			reason: "missing_rate",
		});
		expect(mapped).toMatchObject({
			orgId: "org",
			billingReservationId: "issued-reservation",
			estimatedCostUsd: null,
			rawReportedCostUsd: null,
			costBasis: "unknown",
			dataQuality: "quarantined_no_pricing",
		});
		expect(await settleMapped(mapped)).toMatchObject({
			settled: 0,
			quarantined: 1,
		});
		expect(mocks.settle).not.toHaveBeenCalled();
	});
	it("rejects receipts for a different execution, reservation or Workers AI model", async () => {
		const { receipt, log } = await observe(0.01);
		for (const patch of [
			{ id: crypto.randomUUID() },
			{ billingReservationId: "foreign-reservation" },
			{ requestModel: "@cf/other" },
		]) {
			expect(
				matchesGatewayExecution(log, "test-llm-gateway", "account", {
					...receipt,
					...patch,
				}),
				JSON.stringify(patch),
			).toBe(false);
		}
	});
	it("does not attribute a call from gateway metadata alone", async () => {
		const { log } = await observe(0.01);
		expect(
			matchesGatewayExecution(log, "test-llm-gateway", "account", null),
		).toBe(false);
		expect(
			mapRowToCallCost(log, "test-llm-gateway", {
				execution: null,
				costUsd: null,
				rateVersionId: null,
				reason: "unverified_execution",
			}),
		).toMatchObject({
			orgId: null,
			runId: null,
			workItemId: null,
			executionId: null,
			billingReservationId: null,
		});
	});
});
