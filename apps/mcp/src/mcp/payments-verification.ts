import type { CallToolResult } from "@modelcontextprotocol/server";
import type { PaymentRequired as CorePaymentRequired } from "@x402/core/types";
import {
	buildPaymentRequiredResult,
	type TedixPaymentRequiredResult,
	type X402PaymentRequiredResponse,
} from "@tedix/mcp-shared/payment";
import type { AppTool, ServerContext } from "./server-context";
import {
	decodeFacilitatorPaymentToken,
	verifyFacilitatorPayment,
} from "./x402-facilitator";
import { contentFreeMcpException } from "../log";
import { coreStoreReady } from "../lib/core-store";
import {
	log,
	paymentOrganizationId,
	type TedixToolPaymentPolicy,
} from "./payments-policy";
import {
	buildPaymentRequirements,
	type PaymentProof,
} from "./payments-requirements";
import { buildBudgetGuard } from "./payments-budget";
import {
	recordPaymentEvent,
	reservePaymentRequirement,
} from "./payments-ledger";
import {
	type PendingFacilitatorSettlement,
	facilitatorReceiptId,
	loadFacilitatorReceipt,
} from "./payments-settlement";

export interface PaymentCheckContext {
	agent: ServerContext;
	tool: AppTool;
	args: Record<string, unknown>;
	policy: TedixToolPaymentPolicy;
	requirementId: string;
	proof: PaymentProof | null;
}

export type PaymentRejection = { paid: false; result: CallToolResult };

type BudgetDecision = Record<string, unknown>;

export function policyDecision(
	ctx: PaymentCheckContext,
	reason: string,
	extra?: Record<string, unknown>,
): BudgetDecision {
	return {
		allowed: false,
		reason,
		amount: ctx.policy.amount,
		currency: ctx.policy.currency ?? "USDC",
		network: ctx.policy.network,
		requirementId: ctx.requirementId,
		...extra,
	};
}

export async function rejectPayment(
	ctx: PaymentCheckContext,
	budgetDecision: BudgetDecision,
): Promise<PaymentRejection> {
	const { policy } = ctx;
	const reason =
		typeof budgetDecision.reason === "string"
			? budgetDecision.reason
			: "budget_rejected";
	const detail =
		reason === "budget_paused"
			? "budget policy is paused; paid calls fail closed until it is re-enabled or removed"
			: reason === "budget_store_unavailable"
				? "budget store is unavailable; paid calls fail closed"
				: reason === "budget_load_failed"
					? "budget lookup failed; paid calls fail closed rather than run uncapped"
					: reason === "budget_exceeded"
						? `budget exceeded (${budgetDecision.projected} ${policy.currency ?? "USDC"} projected > ${budgetDecision.maxAmount} ${policy.currency ?? "USDC"} in ${budgetDecision.windowSeconds}s window)`
						: reason;
	const rejectedEvent = await recordPaymentEvent({
		agent: ctx.agent,
		tool: ctx.tool,
		policy,
		args: ctx.args,
		requirementId: ctx.requirementId,
		eventType: "payment_rejected",
		status: "rejected",
		settled: false,
		paymentProof: ctx.proof,
		budgetDecision,
	});
	const budgetOverrideRequest =
		reason === "budget_exceeded" &&
		ctx.agent.callerIdentity?.tediId &&
		rejectedEvent.recorded
			? {
					operation: "mcp.request_budget_override",
					rejectedEventId: rejectedEvent.eventId,
				}
			: null;
	return {
		paid: false,
		result: {
			content: [
				{
					type: "text" as const,
					text: `Payment rejected for tool "${ctx.tool.toolId}": ${detail}.${budgetOverrideRequest ? ` Request human review with mcp.request_budget_override and rejectedEventId ${budgetOverrideRequest.rejectedEventId}; the budget policy must be raised before retry.` : ""}`,
				},
			],
			isError: true,
			_meta: {
				"x-tedix/paymentRejected": {
					reason,
					requirementId: ctx.requirementId,
					toolId: ctx.tool.toolId,
					budgetDecision,
					...(budgetOverrideRequest ? { budgetOverrideRequest } : {}),
				},
			},
		},
	};
}

/**
 * An exact retry of a proof that already has a durable, policy-matching
 * receipt is the same logical settlement. Returning it before the spend window
 * is re-evaluated keeps a response retry from being charged or budgeted twice.
 */
export async function replayFacilitatorReceipt(
	ctx: PaymentCheckContext,
	proof: string,
): Promise<
	| { paid: true; paymentResponse: Record<string, unknown> }
	| PaymentRejection
	| null
> {
	const organizationId = paymentOrganizationId(ctx.agent);
	if (!coreStoreReady(ctx.agent.env) || !organizationId) {
		return rejectPayment(
			ctx,
			policyDecision(ctx, "durable_receipt_store_unavailable"),
		);
	}
	try {
		const replay = await loadFacilitatorReceipt({
			agent: ctx.agent,
			receiptId: await facilitatorReceiptId(proof),
			requirementId: ctx.requirementId,
			tool: ctx.tool,
			policy: ctx.policy,
		});
		return replay ? { paid: true, paymentResponse: replay } : null;
	} catch (error) {
		return rejectPayment(
			ctx,
			policyDecision(ctx, "durable_receipt_lookup_failed", {
				error: error instanceof Error ? error.message : String(error),
			}),
		);
	}
}

export async function settleMockPayment(
	ctx: PaymentCheckContext,
	budgetDecision: BudgetDecision | undefined,
): Promise<
	{ paid: true; paymentResponse: Record<string, unknown> } | PaymentRejection
> {
	const { policy } = ctx;
	const settlementId = crypto.randomUUID();
	const paymentResponse = {
		protocol: "x402",
		mode: "mock",
		requirementId: ctx.requirementId,
		toolId: ctx.tool.toolId,
		amount: policy.amount,
		currency: policy.currency ?? "USDC",
		network: policy.network,
		settled: true,
		receiptId: settlementId,
		ledger: {
			eventId: settlementId,
			table: "mcp_payment_events",
		},
		...(budgetDecision ? { budgetDecision } : {}),
	};
	// Enforce-mode settlements re-check the window atomically at write
	// time: the pre-read decision can go stale under concurrency.
	const budgetGuard = buildBudgetGuard({
		agent: ctx.agent,
		tool: ctx.tool,
		policy,
	});
	const settlement = await recordPaymentEvent({
		agent: ctx.agent,
		tool: ctx.tool,
		policy,
		args: ctx.args,
		requirementId: ctx.requirementId,
		eventType: "payment_settled",
		status: "settled",
		settled: true,
		eventId: settlementId,
		paymentProof: ctx.proof,
		paymentResponse,
		budgetDecision,
		budgetGuard,
	});
	if (settlement.guardRejected || settlement.guardError) {
		return rejectPayment(ctx, {
			...budgetDecision,
			allowed: false,
			reason: settlement.guardRejected
				? "budget_exceeded"
				: "budget_store_unavailable",
		});
	}
	return { paid: true, paymentResponse };
}

/**
 * Verifies a facilitator payment token against a freshly built challenge.
 * Returns null when verification fails so the caller re-issues the
 * payment-required handshake.
 */
export async function verifyFacilitatorProof(
	ctx: PaymentCheckContext,
	proof: string,
	budgetDecision: BudgetDecision | undefined,
): Promise<
	| { paid: true; settlement: PendingFacilitatorSettlement }
	| PaymentRejection
	| null
> {
	const { policy } = ctx;
	if (!policy.facilitatorUrl) {
		return rejectPayment(
			ctx,
			policyDecision(ctx, "facilitator_not_configured"),
		);
	}

	const receiptId = await facilitatorReceiptId(proof);
	try {
		const payload = decodeFacilitatorPaymentToken(proof);
		const paymentRequestId = payload.accepted.extra?.paymentRequestId;
		if (typeof paymentRequestId !== "string" || !paymentRequestId) {
			throw new Error("Payment payload is missing paymentRequestId");
		}
		const challenge = await buildPaymentRequirements({
			agent: ctx.agent,
			tool: ctx.tool,
			policy,
			requirementId: ctx.requirementId,
			paymentRequestId,
		});
		const verified = await verifyFacilitatorPayment({
			challenge: challenge as CorePaymentRequired,
			facilitatorUrl: policy.facilitatorUrl,
			paymentToken: proof,
		});
		return {
			paid: true,
			settlement: {
				verified,
				receiptId,
				requirementId: ctx.requirementId,
				policy,
				tool: ctx.tool,
				args: ctx.args,
				budgetDecision,
			},
		};
	} catch (error) {
		log.warn("Facilitator verification failed", {
			event: "payments.facilitator_verification_failed",
			appId: ctx.agent.appId,
			toolName: ctx.tool.toolId,
			traceId: ctx.agent.traceId,
			paymentReceiptId: receiptId,
			paymentRequirementId: ctx.requirementId,
			outcome: "denied",
			error: contentFreeMcpException(error),
		});
		await recordPaymentEvent({
			agent: ctx.agent,
			tool: ctx.tool,
			policy,
			args: ctx.args,
			requirementId: ctx.requirementId,
			eventType: "payment_rejected",
			status: "rejected",
			settled: false,
			paymentProof: proof,
			budgetDecision: {
				allowed: false,
				reason: "facilitator_verification_failed",
			},
		});
		return null;
	}
}

export async function requestPayment(
	ctx: PaymentCheckContext,
): Promise<
	{ paid: false; result: TedixPaymentRequiredResult } | PaymentRejection
> {
	const paymentRequestId = crypto.randomUUID();
	let requirements: X402PaymentRequiredResponse;
	try {
		requirements = await buildPaymentRequirements({
			agent: ctx.agent,
			tool: ctx.tool,
			policy: ctx.policy,
			requirementId: ctx.requirementId,
			paymentRequestId,
		});
	} catch (error) {
		log.error("Payment requirements build failed", {
			event: "payments.requirements_build_failed",
			appId: ctx.agent.appId,
			toolName: ctx.tool.toolId,
			traceId: ctx.agent.traceId,
			paymentRequirementId: ctx.requirementId,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		return rejectPayment(
			ctx,
			policyDecision(ctx, "payment_requirements_unavailable"),
		);
	}
	await reservePaymentRequirement({
		agent: ctx.agent,
		tool: ctx.tool,
		policy: ctx.policy,
		requirementId: ctx.requirementId,
		paymentRequestId,
		requirements,
	});
	await recordPaymentEvent({
		agent: ctx.agent,
		tool: ctx.tool,
		policy: ctx.policy,
		args: ctx.args,
		requirementId: ctx.requirementId,
		eventType: "payment_required",
		status: "required",
		settled: false,
		eventId: paymentRequestId,
		requirements,
		paymentProof: ctx.proof,
	});

	return {
		paid: false,
		result: buildPaymentRequiredResult({
			protocol: "x402",
			toolId: ctx.tool.toolId,
			requirementId: ctx.requirementId,
			requirements,
		}),
	};
}
