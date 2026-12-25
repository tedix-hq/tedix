import "@tedix/db/test/register-mocked-d1-client";
// Register the D1 client so the outage test reaches the failing binding.
import "@tedix/db/client";
import { X402_PAYMENT_META_KEY } from "@tedix/mcp-shared/payment";
import { describe, expect, it } from "vite-plus/test";
import { checkToolPayment } from "./payments";
import { getToolPaymentPolicy } from "./payments-policy";
import { buildRequirementId } from "./payments-requirements";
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

function agentWithFailingDb(): ServerContext {
	const boom = () => {
		throw new Error("D1_ERROR: Network connection lost");
	};
	return {
		...agentWithoutDb(),
		env: {
			CORE_DATABASE_URL: "postgres://unused/tedix",
			DB: {
				prepare: boom,
				batch: boom,
				exec: boom,
				dump: boom,
				withSession: boom,
			},
		},
	} as unknown as ServerContext;
}

it("uses the default payment lifetime for invalid TTLs and honors valid overrides", () => {
	const lifetime = (ttlSeconds?: number) =>
		getToolPaymentPolicy(paidTool({ ...basePayment(), ttlSeconds }))
			?.ttlSeconds;
	const fallback = lifetime();
	expect(fallback).toBeGreaterThan(0);
	for (const invalid of [-5, 0, 1.5, 1e15]) {
		expect(lifetime(invalid)).toBe(fallback);
	}
	expect(lifetime(600)).toBe(600);
});

describe("checkToolPayment", () => {
	it.each([
		{
			agent: agentWithoutDb(),
			tool: paidTool(
				basePayment({ enabled: false, maxAmount: "1", scope: "organization" }),
			),
			reason: "budget_paused",
		},
		{
			// Only the managed budget can cap this tool if D1 is unavailable.
			agent: agentWithFailingDb(),
			tool: paidTool(basePayment()),
			reason: "budget_load_failed",
		},
	])(
		"rejects a matching mock proof with $reason",
		async ({ agent, tool, reason }) => {
			const args = {};
			const requirementId = await buildRequirementId(agent, tool, args);
			const outcome = await checkToolPayment({
				agent,
				tool,
				args,
				extra: {
					_meta: { [X402_PAYMENT_META_KEY]: { mockPaid: true, requirementId } },
				},
			});
			expect(outcome).toMatchObject({
				paid: false,
				result: { _meta: { "x-tedix/paymentRejected": { reason } } },
			});
		},
	);

	it("denies a priced tool whose network is not CAIP-2 instead of running it unpriced", async () => {
		const tool = paidTool({ ...basePayment(), network: "solana-devnet" });
		const outcome = await checkToolPayment({
			agent: agentWithoutDb(),
			tool,
			args: { topic: "v1-network" },
		});
		expect(outcome).toMatchObject({
			paid: false,
			result: {
				_meta: {
					"x-tedix/paymentRejected": { reason: "invalid_payment_network" },
				},
			},
		});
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
