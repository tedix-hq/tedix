import { X402_PAYMENT_META_KEY } from "@tedix/mcp-shared/payment";
import { PaymentRequiredV2Schema } from "@x402/core/schemas";
import { describe, expect, it } from "vite-plus/test";
import { checkToolPayment } from "./payments";
import {
	DEFAULT_PAYMENT_TTL_SECONDS,
	getToolPaymentPolicy,
} from "./payments-policy";
import type { AppTool, ServerContext } from "./server-context";

const ORG_ID = "0f0f0f0f-0000-4000-8000-000000000001";

function paidTool(payment: Record<string, unknown>): AppTool {
	return {
		id: "a0e5cef4-ae8d-4451-9ef8-056241c57aea",
		toolId: "premium_research_brief",
		config: {
			transport: "rpc",
			endpoint: "payments/demoPaidTool",
			"x-tedix/payment": payment,
		},
		meta: null,
	} as unknown as AppTool;
}

function basePayment(
	budget?: Record<string, unknown>,
): Record<string, unknown> {
	return {
		enabled: true,
		protocol: "x402",
		mode: "mock",
		amount: "0.01",
		currency: "USDC",
		network: "solana:devnet",
		recipient: "TedixPayMeshDemo111111111111111111111111111",
		...(budget ? { budget } : {}),
	};
}

function agentWithoutDb(): ServerContext {
	return {
		env: {},
		appId: "07ed3daf-ce65-480d-846a-9e93e5843461",
		appSlug: "paymesh-demo",
		app: { organizationId: ORG_ID },
		callerIdentity: undefined,
	} as unknown as ServerContext;
}

/**
 * A bound D1 that throws on every access, standing in for a transient D1
 * outage during policy resolution. The binding exists — that is the point:
 * `budget_store_unavailable` already covers a missing binding, and the gap was
 * a binding that is present but failing.
 */
function agentWithFailingDb(): ServerContext {
	const boom = () => {
		throw new Error("D1_ERROR: Network connection lost");
	};
	return {
		env: {
			DB: {
				prepare: boom,
				batch: boom,
				exec: boom,
				dump: boom,
				withSession: boom,
			},
		},
		appId: "07ed3daf-ce65-480d-846a-9e93e5843461",
		appSlug: "paymesh-demo",
		app: { organizationId: ORG_ID },
		callerIdentity: undefined,
	} as unknown as ServerContext;
}

describe("getToolPaymentPolicy ttlSeconds", () => {
	it("falls back to the default for out-of-range TTLs", () => {
		for (const ttlSeconds of [-5, 0, 1.5, 1e15]) {
			expect(
				getToolPaymentPolicy(paidTool({ ...basePayment(), ttlSeconds }))
					?.ttlSeconds,
			).toBe(DEFAULT_PAYMENT_TTL_SECONDS);
		}
		expect(
			getToolPaymentPolicy(paidTool({ ...basePayment(), ttlSeconds: 600 }))
				?.ttlSeconds,
		).toBe(600);
	});
});

describe("checkToolPayment budget gate", () => {
	it("fails closed on a paused budget even with a valid mock proof", async () => {
		const agent = agentWithoutDb();
		const tool = paidTool(
			basePayment({ enabled: false, maxAmount: "1", scope: "organization" }),
		);
		const args = { topic: "paused" };
		const outcome = await checkToolPayment({
			agent,
			tool,
			args,
			extra: {
				_meta: {
					[X402_PAYMENT_META_KEY]: {
						mockPaid: true,
						requirementId: "tedix-x402-any",
					},
				},
			},
		});
		expect(outcome.paid).toBe(false);
		if (outcome.paid) throw new Error("unreachable");
		const rejected = (outcome.result as { _meta?: Record<string, unknown> })
			._meta?.["x-tedix/paymentRejected"] as { reason?: string } | undefined;
		expect(rejected?.reason).toBe("budget_paused");
	});

	it("fails closed when the budget LOOKUP throws, not just when the binding is missing", async () => {
		// The managed-budget lookup is the only source of a cap for org- and
		// tedi-scoped budgets, so a thrown lookup used to fall through to a
		// policy with no budget — which evaluateBudget treats as allowed. The
		// settlement leg was already fail-closed; this is the load leg.
		const agent = agentWithFailingDb();
		const tool = paidTool(basePayment());
		const outcome = await checkToolPayment({
			agent,
			tool,
			args: { topic: "d1-outage" },
			extra: {
				_meta: {
					[X402_PAYMENT_META_KEY]: {
						mockPaid: true,
						requirementId: "tedix-x402-any",
					},
				},
			},
		});
		expect(outcome.paid).toBe(false);
		if (outcome.paid) throw new Error("unreachable");
		const rejected = (outcome.result as { _meta?: Record<string, unknown> })
			._meta?.["x-tedix/paymentRejected"] as { reason?: string } | undefined;
		expect(rejected?.reason).toBe("budget_load_failed");
	});

	it("denies a priced tool whose network is not CAIP-2 instead of running it unpriced", async () => {
		const tool = paidTool({ ...basePayment(), network: "solana-devnet" });
		const outcome = await checkToolPayment({
			agent: agentWithoutDb(),
			tool,
			args: { topic: "v1-network" },
		});
		expect(outcome.paid).toBe(false);
		if (outcome.paid) throw new Error("unreachable");
		const rejected = (outcome.result as { _meta?: Record<string, unknown> })
			._meta?.["x-tedix/paymentRejected"] as { reason?: string } | undefined;
		expect(rejected?.reason).toBe("invalid_payment_network");
	});
});

describe("Connect never pays", () => {
	it("rejects inline metadata proofs even for an unpriced inner tool", async () => {
		const agent = {
			...agentWithoutDb(),
			appSlug: "tenant-unified",
			connectionAppSlug: "connect",
		};
		const outcome = await checkToolPayment({
			agent,
			tool: { config: null, meta: null } as AppTool,
			args: {},
			extra: { _meta: { "x402/payment": "proof" } },
		});
		expect(outcome.paid).toBe(false);
	});
});
