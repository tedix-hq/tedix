import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { ensurePaymentBudgetOverrideRequest } from "@tedix/db/queries/approvals/create";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { getMcpPaymentEventByIdForOrg } from "@tedix/db/queries/mcp-payments-events";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

async function budgetOverrideRequestId(eventId: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(`mcp-budget-override:${eventId}`),
		),
	);
	const bytes = digest.slice(0, 16);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function requestBudgetOverrideForTedi(
	context: BaseContext,
	organizationId: string,
	tediId: string,
	input: { rejectedEventId: string; reason: string },
) {
	return requestBudgetOverride(context, organizationId, input, {
		tediId,
		actorId: tediId,
		actorType: "tedi",
	});
}

/**
 * The person asking needs billing:read; the request still belongs to the
 * tedi whose payment was refused, so its approval follows the same review.
 * Raising a budget still requires billing:manage.
 */
export function requestBudgetOverrideForAdmin(
	context: BaseContext,
	organizationId: string,
	actorUserId: string,
	input: { rejectedEventId: string; reason: string },
) {
	return requestBudgetOverride(context, organizationId, input, {
		tediId: null,
		actorId: actorUserId,
		actorType: "user",
	});
}

async function requestBudgetOverride(
	context: BaseContext,
	organizationId: string,
	input: { rejectedEventId: string; reason: string },
	requester: {
		tediId: string | null;
		actorId: string;
		actorType: "tedi" | "user";
	},
) {
	const event = await getMcpPaymentEventByIdForOrg(context.db, {
		id: input.rejectedEventId,
		organizationId,
	});
	const tediId = event?.tediId;
	if (
		!event ||
		!tediId ||
		(requester.tediId !== null && tediId !== requester.tediId) ||
		event.eventType !== "payment_rejected" ||
		event.budgetDecision?.reason !== "budget_exceeded"
	) {
		throw createError(ErrorCodes.NOT_FOUND, "Budget rejection not found");
	}
	const decision = event.budgetDecision;
	const requestId = await budgetOverrideRequestId(event.id);
	const now = new Date();
	const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
	const workflowId = `approval-${requestId}`;
	const { request, created } = await ensurePaymentBudgetOverrideRequest(
		context.db,
		{
			id: requestId,
			orgId: organizationId,
			tediId,
			actionType: "payment_budget_override",
			description: `Review a budget increase for ${event.appSlug}:${event.toolId}. ${input.reason} Raise the matching Payments policy before approving; approval alone never authorizes payment.`,
			payload: {
				kind: "payment_budget_override",
				rejectedEventId: event.id,
				requirementId: event.requirementId,
				appSlug: event.appSlug,
				toolId: event.toolId,
				amount: event.amount,
				currency: event.currency ?? "USDC",
				network: event.network,
				recipient: event.recipient,
				currentMaxAmount:
					typeof decision.maxAmount === "string" ? decision.maxAmount : null,
				projectedAmount:
					typeof decision.projected === "string" ? decision.projected : null,
			},
			createdAt: now.toISOString(),
			expiresAt: expiresAt.toISOString(),
			workflowId,
		},
	);
	if (created) {
		try {
			await context.env.APPROVAL_WORKFLOW.create({
				id: workflowId,
				params: {
					approvalRequestId: requestId,
					tediId,
					orgId: organizationId,
					ttlHours: 7 * 24,
				},
			});
		} catch (error) {
			console.error("Failed to start budget override approval workflow", {
				exception: safeExceptionTopology(error),
			});
		}
	}
	await insertAuditEvent(context.db, {
		id: `payment-budget-override:${requestId}`,
		ignoreDuplicates: true,
		organizationId,
		actorId: requester.actorId,
		actorType: requester.actorType,
		action: "approval.requested",
		resourceType: "approval_request",
		resourceId: requestId,
		metadata: {
			actionType: "payment_budget_override",
			rejectedEventId: event.id,
		},
	});
	return { approvalRequestId: request.id, status: request.status, created };
}
