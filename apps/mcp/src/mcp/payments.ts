import {
	CONNECT_PAYMENT_DENIED,
	hasPaymentProof,
	isNonPayingConnection,
} from "./connect-payment-policy";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
	type TedixPaymentRequiredResult,
	X402_PAYMENT_RESPONSE_META_KEY,
} from "@tedix/mcp-shared/payment";
import type { AppTool, ServerContext } from "./server-context";
import {
	getToolPaymentPolicy,
	resolveToolPaymentPolicy,
} from "./payments-policy";
import {
	buildRequirementId,
	getPaymentProof,
	isMockPaymentValid,
} from "./payments-requirements";
import { evaluateBudget } from "./payments-budget";
import type { PendingFacilitatorSettlement } from "./payments-settlement";
import {
	type PaymentCheckContext,
	policyDecision,
	rejectPayment,
} from "./payments-rejection";
import {
	replayFacilitatorReceipt,
	requestPayment,
	settleMockPayment,
	verifyFacilitatorProof,
} from "./payments-verification";

export async function checkToolPayment(params: {
	agent: ServerContext;
	tool: AppTool;
	args: Record<string, unknown>;
	extra?: { _meta?: Record<string, unknown> };
}): Promise<
	| {
			paid: true;
			paymentResponse?: Record<string, unknown>;
			settlement?: PendingFacilitatorSettlement;
	  }
	| { paid: false; result: TedixPaymentRequiredResult | CallToolResult }
> {
	if (
		isNonPayingConnection(
			params.agent.connectionAppSlug ?? params.agent.appSlug,
		) &&
		(hasPaymentProof(undefined, params.extra?._meta) ||
			getToolPaymentPolicy(params.tool))
	) {
		return {
			paid: false,
			result: {
				isError: true,
				content: [{ type: "text", text: CONNECT_PAYMENT_DENIED }],
			},
		};
	}
	const resolved = await resolveToolPaymentPolicy({
		agent: params.agent,
		tool: params.tool,
	});
	if (resolved.kind === "unpriced") return { paid: true };
	if (
		isNonPayingConnection(
			params.agent.connectionAppSlug ?? params.agent.appSlug,
		)
	) {
		return {
			paid: false,
			result: {
				isError: true,
				content: [{ type: "text", text: CONNECT_PAYMENT_DENIED }],
			},
		};
	}
	const policy = resolved.policy;
	if (resolved.kind === "invalidNetwork") {
		return {
			paid: false,
			result: {
				isError: true,
				content: [
					{
						type: "text",
						text: `Payment rejected for tool "${params.tool.toolId}": its payment policy names network "${policy.network}", which is not a CAIP-2 network id such as "eip155:8453" or "solana:devnet". Paid calls fail closed until the tool's payment policy is fixed.`,
					},
				],
				_meta: {
					"x-tedix/paymentRejected": {
						reason: "invalid_payment_network",
						toolId: params.tool.toolId,
					},
				},
			},
		};
	}

	const requirementId = await buildRequirementId(
		params.agent,
		params.tool,
		params.args,
	);
	const proof = getPaymentProof(params.extra);
	const ctx: PaymentCheckContext = {
		agent: params.agent,
		tool: params.tool,
		args: params.args,
		policy,
		requirementId,
		proof,
	};

	// A budget lookup that threw tells us nothing about the tenant's cap, so it
	// must deny. Absence is different and still allows: a paid tool with no
	// configured budget is a valid setup where the payment itself is the gate.
	// Collapsing the two is what let a transient D1 error run a capped tenant
	// uncapped.
	if (resolved.kind === "loadFailed") {
		return rejectPayment(
			ctx,
			policyDecision(ctx, "budget_load_failed", { error: resolved.error }),
		);
	}

	if (policy.mode === "facilitator" && typeof proof === "string") {
		const replay = await replayFacilitatorReceipt(ctx, proof);
		if (replay) return replay;
	}

	// The budget gate runs before every outcome — settlement and the
	// payment-required handshake — so no future settlement path (facilitator
	// or otherwise) can bypass it, and callers are never asked to pay an
	// amount the budget would reject on redemption.
	const budgetDecision = await evaluateBudget({
		agent: params.agent,
		tool: params.tool,
		policy,
		requirementId,
	});
	if (budgetDecision && budgetDecision.allowed === false) {
		return rejectPayment(ctx, budgetDecision);
	}

	if (
		policy.mode === "mock" &&
		isMockPaymentValid({
			proof,
			tool: params.tool,
			policy,
			requirementId,
		})
	) {
		return settleMockPayment(ctx, budgetDecision);
	}

	if (policy.mode === "facilitator" && typeof proof === "string") {
		const verified = await verifyFacilitatorProof(ctx, proof, budgetDecision);
		if (verified) return verified;
	}

	return requestPayment(ctx);
}

export function attachPaymentResponseMeta<
	T extends { _meta?: Record<string, unknown> },
>(result: T, paymentResponse: Record<string, unknown> | undefined): T {
	if (!paymentResponse) return result;
	return {
		...result,
		_meta: {
			...result._meta,
			[X402_PAYMENT_RESPONSE_META_KEY]: paymentResponse,
		},
	};
}
