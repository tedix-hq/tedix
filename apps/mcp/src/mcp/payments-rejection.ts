import type { CallToolResult } from "@modelcontextprotocol/server";
import type { AppTool, ServerContext } from "./server-context";
import type { TedixToolPaymentPolicy } from "./payments-policy";
import type { PaymentProof } from "./payments-requirements";
import { recordPaymentEvent } from "./payments-ledger";

export interface PaymentCheckContext {
	agent: ServerContext;
	tool: AppTool;
	args: Record<string, unknown>;
	policy: TedixToolPaymentPolicy;
	requirementId: string;
	proof: PaymentProof | null;
}

export type PaymentRejection = { paid: false; result: CallToolResult };

export type BudgetDecision = Record<string, unknown>;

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
