import "@tedix/db/test/register-mocked-d1-client";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { AppTool, ServerContext } from "./server-context";
import {
	clearFacilitatorCacheForTests,
	decodeFacilitatorPaymentToken,
} from "./x402-facilitator";

const ORG_ID = "0f0f0f0f-0000-4000-8000-000000000001";
const RECIPIENT = "0x1111111111111111111111111111111111111111";

const state = vi.hoisted(() => ({
	storedEvent: null as Record<string, unknown> | null,
	recordedEvents: [] as Array<Record<string, unknown>>,
}));

const dbMocks = vi.hoisted(() => ({
	getEffectiveMcpPaymentPolicy: vi.fn(async () => null),
	getMcpPaymentEventByIdForOrg: vi.fn(async () => state.storedEvent),
	insertMcpPaymentEvent: vi.fn(async (_db, event) => {
		state.recordedEvents.push(event as Record<string, unknown>);
		return event;
	}),
	insertSettledMcpPaymentEventWithinBudget: vi.fn(async (_db, event) => {
		state.recordedEvents.push(event as Record<string, unknown>);
		state.storedEvent = event as Record<string, unknown>;
		return true;
	}),
	sumSettledMcpPaymentAmount: vi.fn(async () => 0),
	updateMcpPaymentReservationStatus: vi.fn(async () => null),
	upsertMcpPaymentReservation: vi.fn(async (_db, reservation) => reservation),
}));

vi.mock("@tedix/db/client", () => ({
	createDbClient: () => ({ mocked: true }),
}));
vi.mock("@tedix/db/queries/mcp-payments", () => dbMocks);
vi.mock("@tedix/db/queries/mcp-payments-budget-guard", () => dbMocks);
vi.mock("@tedix/db/queries/mcp-payments-events", () => dbMocks);
vi.mock("@tedix/db/queries/mcp-payments-policies", () => dbMocks);
vi.mock("@tedix/db/queries/audit/write", () => ({
	insertAuditEvent: vi.fn(async () => null),
}));
vi.mock("@tedix/db/queries/rationale-records/writes", () => ({
	completeRationaleRecord: vi.fn(async () => null),
	createRationaleRecord: vi.fn(async () => null),
}));
vi.mock("@tedix/db/queries/tools/app-tools", () => ({
	getToolById: vi.fn(async () => null),
}));

import { checkToolPayment } from "./payments";
import { settleToolPayment } from "./payments-settlement";

const tool = {
	id: "a0e5cef4-ae8d-4451-9ef8-056241c57aea",
	toolId: "premium_research_brief",
	config: {
		transport: "rpc",
		endpoint: "payments/demoPaidTool",
		"x-tedix/payment": {
			enabled: true,
			protocol: "x402",
			mode: "facilitator",
			amount: "0.01",
			currency: "USDC",
			network: "eip155:84532",
			recipient: RECIPIENT,
			facilitatorUrl: "https://facilitator.example",
			budget: {
				enabled: true,
				maxAmount: "1",
				windowSeconds: 3600,
				scope: "organization",
				mode: "enforce",
			},
		},
	},
	meta: null,
} as unknown as AppTool;

const agent = {
	env: { CORE_DATABASE_URL: "postgres://unused/tedix" },
	appId: "07ed3daf-ce65-480d-846a-9e93e5843461",
	appSlug: "paymesh-demo",
	app: { organizationId: ORG_ID },
	callerIdentity: undefined,
} as unknown as ServerContext;

const call = { agent, tool, args: { topic: "Cloudflare agentic payments" } };

async function issuePayment(): Promise<PaymentPayload> {
	const unpaid = await checkToolPayment(call);
	if (unpaid.paid) throw new Error("expected payment challenge");
	const challenge = unpaid.result._meta?.["x402/error"] as PaymentRequired;
	return {
		x402Version: challenge.x402Version,
		resource: challenge.resource,
		accepted: challenge.accepts[0]!,
		payload: { signature: "0xsigned", authorization: { nonce: "nonce-1" } },
	};
}

function submitPayment(token: string) {
	return checkToolPayment({
		...call,
		extra: { _meta: { "x402/payment": token } },
	});
}

async function verifyPayment(token: string) {
	const verified = await submitPayment(token);
	if (!verified.paid || !verified.settlement) {
		throw new Error("expected a verified payment pending settlement");
	}
	return verified.settlement;
}

function requestPath(input: RequestInfo | URL): string {
	return new URL(input instanceof Request ? input.url : String(input)).pathname;
}

function paymentRequests(): string[] {
	return vi
		.mocked(fetch)
		.mock.calls.map(([input]) => requestPath(input))
		.filter((path) => path !== "/supported");
}

it.each([btoa("null"), "%%%"])("rejects malformed x402 token %s", (token) => {
	expect(() => decodeFacilitatorPaymentToken(token)).toThrow(
		/^Invalid x402 payment token$/,
	);
});

describe("x402 facilitator settlement", () => {
	beforeEach(() => {
		clearFacilitatorCacheForTests();
		state.storedEvent = null;
		state.recordedEvents.length = 0;
		vi.clearAllMocks();
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const path = requestPath(input);
				if (path.endsWith("/supported")) {
					return Response.json({
						kinds: [
							{
								x402Version: 2,
								scheme: "exact",
								network: "eip155:84532",
							},
						],
						extensions: [],
						signers: {},
					});
				}
				if (path.endsWith("/verify")) {
					return Response.json({ isValid: true, payer: "0x2222" });
				}
				if (path.endsWith("/settle")) {
					return Response.json({
						success: true,
						transaction: "0xsettled",
						network: "eip155:84532",
						payer: "0x2222",
						amount: "10000",
					});
				}
				return Response.json({ error: `unexpected ${path}` }, { status: 404 });
			}),
		);
	});

	it("verifies and settles once, persists a redacted receipt, and replays settlement", async () => {
		const payload = await issuePayment();
		expect(payload.accepted).toMatchObject({
			amount: "10000",
			payTo: RECIPIENT,
		});
		const token = encodePaymentSignatureHeader(payload);
		const pending = await verifyPayment(token);
		expect(paymentRequests()).toEqual(["/verify"]);

		const settled = await settleToolPayment(agent, pending);
		if (!settled.settled) throw new Error("expected a settled payment");
		expect(settled.paymentResponse).toMatchObject({
			transaction: "0xsettled",
			settledAmountAtomic: "10000",
		});
		expect(state.storedEvent).toMatchObject({
			status: "settled",
			paymentProof: {
				paymentPayloadHash: expect.stringMatching(/^[0-9a-f]{64}$/),
			},
		});
		expect(JSON.stringify(state.storedEvent)).not.toContain(token);

		expect(await submitPayment(token)).toEqual({
			paid: true,
			paymentResponse: settled.paymentResponse,
		});
		expect(paymentRequests()).toEqual(["/verify", "/settle"]);
	});

	it("rejects a proof that does not match the issued amount", async () => {
		const payload = await issuePayment();
		payload.accepted.amount = "1";

		expect(
			await submitPayment(encodePaymentSignatureHeader(payload)),
		).toMatchObject({
			paid: false,
		});
		expect(state.recordedEvents).toContainEqual(
			expect.objectContaining({
				status: "rejected",
				budgetDecision: expect.objectContaining({
					reason: "facilitator_verification_failed",
				}),
			}),
		);
		expect(paymentRequests()).toEqual([]);
	});

	it("fails closed when the durable receipt is rejected by the budget guard", async () => {
		dbMocks.insertSettledMcpPaymentEventWithinBudget.mockResolvedValueOnce(
			false,
		);
		const pending = await verifyPayment(
			encodePaymentSignatureHeader(await issuePayment()),
		);

		expect(await settleToolPayment(agent, pending)).toMatchObject({
			settled: false,
		});
	});
});
