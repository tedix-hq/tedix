import type { DbClient } from "@tedix/db/client";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import {
	completeRationaleRecord,
	createRationaleRecord,
} from "@tedix/db/queries/rationale-records/writes";
import type {
	McpPaymentEventType,
	McpPaymentStatus,
} from "@tedix/db/schema/mcp-payments";
import { toJsonRecord } from "@tedix/db/utils/json";
import { contentFreeMcpException } from "../log";
import {
	log,
	paymentOrganizationId,
	type TedixToolPaymentPolicy,
} from "./payments-policy";
import type { AppTool, ServerContext } from "./server-context";

export function optionalJsonRecord(
	value: unknown,
): ReturnType<typeof toJsonRecord> | undefined {
	return value === undefined ? undefined : toJsonRecord(value);
}

function paymentActor(params: { agent: ServerContext }): {
	actorId: string;
	actorType: "user" | "service" | "tedi" | "m2m" | "external_agent";
} {
	const identity = params.agent.callerIdentity;
	if (identity?.tediId) return { actorId: identity.tediId, actorType: "tedi" };
	if (identity?.externalAgentPrincipalId) {
		return {
			actorId: identity.externalAgentPrincipalId,
			actorType: "external_agent",
		};
	}
	if (identity?.userId) return { actorId: identity.userId, actorType: "user" };
	if (identity?.clientId)
		return { actorId: identity.clientId, actorType: "m2m" };
	if (identity?.authType === "apiKey")
		return { actorId: "api-key", actorType: "service" };
	if (identity?.authType === "service")
		return { actorId: "service", actorType: "service" };
	return { actorId: "anonymous", actorType: "service" };
}

export function paymentDecisionRationale(params: {
	eventType: McpPaymentEventType;
	status: McpPaymentStatus;
	policy: TedixToolPaymentPolicy;
	tool: AppTool;
	budgetDecision?: Record<string, unknown>;
}): string {
	if (params.eventType === "payment_required") {
		return `Requested ${params.policy.amount} ${params.policy.currency ?? "USDC"} on ${params.policy.network} before executing paid MCP tool ${params.tool.toolId}.`;
	}
	if (params.eventType === "payment_rejected") {
		const reason =
			typeof params.budgetDecision?.reason === "string"
				? params.budgetDecision.reason
				: "payment_policy_rejected";
		return `Rejected paid MCP tool ${params.tool.toolId} because ${reason}.`;
	}
	return `Accepted ${params.policy.mode ?? "mock"} x402 proof and settled ${params.policy.amount} ${params.policy.currency ?? "USDC"} on ${params.policy.network} for paid MCP tool ${params.tool.toolId}.`;
}

export async function writeAuditAndRationale(params: {
	db: DbClient;
	agent: ServerContext;
	tool: AppTool;
	policy: TedixToolPaymentPolicy;
	eventId: string;
	eventType: McpPaymentEventType;
	status: McpPaymentStatus;
	requirementId: string;
	paymentResponse?: Record<string, unknown>;
	budgetDecision?: Record<string, unknown>;
	decisionRationale: string;
}): Promise<{ auditEventId?: string; rationaleRecordId?: string }> {
	const orgId = paymentOrganizationId(params.agent);
	const ids: { auditEventId?: string; rationaleRecordId?: string } = {};
	if (!orgId) return ids;

	const actor = paymentActor({ agent: params.agent });
	try {
		const auditEventId = crypto.randomUUID();
		await insertAuditEvent(params.db, {
			id: auditEventId,
			organizationId: orgId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: `mcp.payment.${params.status}`,
			resourceType: "mcp_payment_event",
			resourceId: params.eventId,
			metadata: toJsonRecord({
				eventId: params.eventId,
				eventType: params.eventType,
				requirementId: params.requirementId,
				appId: params.agent.appId,
				appSlug: params.agent.appSlug,
				toolId: params.tool.toolId,
				amount: params.policy.amount,
				currency: params.policy.currency ?? "USDC",
				network: params.policy.network,
				paymentResponse: params.paymentResponse,
				budgetDecision: params.budgetDecision,
				decisionRationale: params.decisionRationale,
			}),
		});
		ids.auditEventId = auditEventId;
	} catch (err) {
		log.warn("Payment audit event write failed", {
			event: "payments.audit_write_failed",
			appId: params.agent.appId,
			toolName: params.tool.toolId,
			paymentEventId: params.eventId,
			outcome: "unavailable",
			error: contentFreeMcpException(err),
		});
	}

	const tediId = params.agent.callerIdentity?.tediId;
	if (!tediId) return ids;

	try {
		const rationaleRecordId = crypto.randomUUID();
		// WS1 execution link: the paid tool call, span-checkable via the
		// mcp_payment_events row this episode settled under.
		const paymentToolCallRef = `mcp_payment_event:${params.eventId}:${params.tool.toolId}`;
		await createRationaleRecord(params.db, {
			id: rationaleRecordId,
			tediId,
			orgId,
			action: `mcp.payment.${params.status}`,
			rationale: params.decisionRationale,
			category: "custom",
			confidence: 0.9,
			evidence: toJsonRecord({
				eventId: params.eventId,
				requirementId: params.requirementId,
				appSlug: params.agent.appSlug,
				toolId: params.tool.toolId,
				paymentResponse: params.paymentResponse,
				budgetDecision: params.budgetDecision,
			}),
			toolCallRefs: [paymentToolCallRef],
			createdAt: new Date().toISOString(),
		});
		const receiptRef = params.paymentResponse?.receiptId ?? params.eventId;
		await completeRationaleRecord(params.db, rationaleRecordId, orgId, {
			outcome:
				params.status === "settled"
					? `Paid MCP tool ${params.tool.toolId} settled with receipt ${receiptRef}.`
					: params.status === "rejected"
						? `Paid MCP tool ${params.tool.toolId} was rejected by payment policy.`
						: `Paid MCP tool ${params.tool.toolId} returned x402 requirements.`,
			outcomeStatus:
				params.status === "settled"
					? "success"
					: params.status === "rejected"
						? "failure"
						: "partial",
			// Settled success is proven by the settlement receipt / payment event.
			...(params.status === "settled"
				? {
						proofRef: {
							kind: "tool_call" as const,
							ref: `${paymentToolCallRef}:receipt:${receiptRef}`,
						},
					}
				: {}),
			completedAt: new Date().toISOString(),
		});
		ids.rationaleRecordId = rationaleRecordId;
	} catch (err) {
		log.warn("Payment rationale record write failed", {
			event: "payments.rationale_write_failed",
			appId: params.agent.appId,
			toolName: params.tool.toolId,
			paymentEventId: params.eventId,
			outcome: "unavailable",
			error: contentFreeMcpException(err),
		});
	}

	return ids;
}
