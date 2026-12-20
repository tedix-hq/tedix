import type { DbClient } from "@tedix/db/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { coreStoreReady } from "../lib/core-store";
import {
	updateMcpPaymentReservationStatus,
	upsertMcpPaymentReservation,
} from "@tedix/db/queries/mcp-payments";
import {
	insertSettledMcpPaymentEventWithinBudget,
	type McpSettlementBudgetGuard,
} from "@tedix/db/queries/mcp-payments-budget-guard";
import { insertMcpPaymentEvent } from "@tedix/db/queries/mcp-payments-events";
import type {
	McpPaymentEventType,
	McpPaymentStatus,
	NewMcpPaymentEvent,
} from "@tedix/db/schema/mcp-payments";
import { toJsonRecord } from "@tedix/db/utils/json";
import { type X402PaymentRequiredResponse } from "@tedix/mcp-shared/payment";
import type { AppTool, ServerContext } from "./server-context";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { contentFreeMcpException } from "../log";
import {
	log,
	DEFAULT_PAYMENT_TTL_SECONDS,
	type TedixToolPaymentPolicy,
	paymentOrganizationId,
} from "./payments-policy";
import {
	type PaymentProof,
	redactedPaymentProof,
} from "./payments-requirements";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	optionalJsonRecord,
	paymentDecisionRationale,
	writeAuditAndRationale,
} from "./payments-ledger-audit";

export async function recordPaymentEvent(params: {
	agent: ServerContext;
	tool: AppTool;
	policy: TedixToolPaymentPolicy;
	args: Record<string, unknown>;
	requirementId: string;
	eventType: McpPaymentEventType;
	status: McpPaymentStatus;
	settled: boolean;
	eventId?: string;
	requirements?: X402PaymentRequiredResponse;
	paymentProof?: PaymentProof | null;
	paymentResponse?: Record<string, unknown>;
	budgetDecision?: Record<string, unknown>;
	/**
	 * When set, the event insert runs the atomic budget-window guard: the
	 * insert and the window SUM are one D1 statement, so concurrent
	 * settlements cannot both pass a stale read.
	 */
	budgetGuard?: McpSettlementBudgetGuard;
	/** Real-rail receipts must be durable before paid output is released. */
	requireDurable?: boolean;
}): Promise<{
	eventId: string;
	guardRejected: boolean;
	guardError: boolean;
	recorded: boolean;
}> {
	const eventId = params.eventId ?? crypto.randomUUID();
	const toolArgsHash = await sha256Hex(stableStringify(params.args));

	if (!coreStoreReady(params.agent.env))
		return {
			eventId,
			guardRejected: false,
			guardError: false,
			recorded: false,
		};
	const db = coreDb(params.agent.env);
	const decisionRationale = paymentDecisionRationale({
		eventType: params.eventType,
		status: params.status,
		policy: params.policy,
		tool: params.tool,
		budgetDecision: params.budgetDecision,
	});
	const linkedEvidence = await writeAuditAndRationale({
		db,
		agent: params.agent,
		tool: params.tool,
		policy: params.policy,
		eventId,
		eventType: params.eventType,
		status: params.status,
		requirementId: params.requirementId,
		paymentResponse: params.paymentResponse,
		budgetDecision: params.budgetDecision,
		decisionRationale,
	});

	const row: NewMcpPaymentEvent = {
		id: eventId,
		requirementId: params.requirementId,
		eventType: params.eventType,
		status: params.status,
		protocol: "x402",
		mode: params.policy.mode ?? "mock",
		network: params.policy.network,
		asset: params.policy.asset ?? params.policy.currency ?? "USDC",
		currency: params.policy.currency ?? "USDC",
		amount: params.policy.amount,
		recipient: params.policy.recipient,
		resource:
			params.requirements?.resource.url ??
			`mcp://${params.agent.appSlug}/tools/${params.tool.toolId}#${params.requirementId}`,
		appId: params.agent.appId,
		appSlug: params.agent.appSlug,
		organizationId: paymentOrganizationId(params.agent) ?? null,
		toolRowId: params.tool.id,
		toolId: params.tool.toolId,
		tediId: params.agent.callerIdentity?.tediId ?? null,
		userId: params.agent.callerIdentity?.userId ?? null,
		clientId: params.agent.callerIdentity?.clientId ?? null,
		authType: params.agent.callerIdentity?.authType ?? null,
		traceId: params.agent.traceId,
		toolArgsHash,
		settled: params.settled,
		requirements: optionalJsonRecord(params.requirements),
		paymentProof: optionalJsonRecord(
			(await redactedPaymentProof(params.paymentProof ?? null)) ?? undefined,
		),
		paymentResponse: optionalJsonRecord(params.paymentResponse),
		budgetPolicy: optionalJsonRecord(params.policy.budget),
		budgetDecision: optionalJsonRecord(params.budgetDecision),
		decisionRationale,
		auditEventId: linkedEvidence.auditEventId,
		rationaleRecordId: linkedEvidence.rationaleRecordId,
	};

	try {
		if (params.budgetGuard) {
			const inserted = await insertSettledMcpPaymentEventWithinBudget(
				db,
				row,
				params.budgetGuard,
			);
			if (!inserted)
				return {
					eventId,
					guardRejected: true,
					guardError: false,
					recorded: false,
				};
		} else {
			await insertMcpPaymentEvent(db, row);
		}
		await updatePaymentReservationForEvent({
			db,
			agent: params.agent,
			requirementId: params.requirementId,
			status: params.status,
			eventId,
			budgetDecision: params.budgetDecision,
		});
	} catch (err) {
		log.error("Payment event write failed", {
			event: "payments.event_write_failed",
			appId: params.agent.appId,
			toolName: params.tool.toolId,
			traceId: params.agent.traceId,
			paymentEventId: eventId,
			paymentRequirementId: params.requirementId,
			outcome: "unavailable",
			error: contentFreeMcpException(err),
		});
		// A guarded settlement that cannot reach the store must fail closed —
		// an unverifiable budget is not an approval.
		if (params.budgetGuard || params.requireDurable)
			return {
				eventId,
				guardRejected: false,
				guardError: true,
				recorded: false,
			};
		return {
			eventId,
			guardRejected: false,
			guardError: false,
			recorded: false,
		};
	}

	return { eventId, guardRejected: false, guardError: false, recorded: true };
}

export async function reservePaymentRequirement(params: {
	agent: ServerContext;
	tool: AppTool;
	policy: TedixToolPaymentPolicy;
	requirementId: string;
	paymentRequestId: string;
	requirements: X402PaymentRequiredResponse;
}): Promise<void> {
	if (!coreStoreReady(params.agent.env)) return;
	const organizationId = paymentOrganizationId(params.agent);
	if (!organizationId) return;

	const db = coreDb(params.agent.env);
	const ttlSeconds = params.policy.ttlSeconds ?? DEFAULT_PAYMENT_TTL_SECONDS;
	const expiresAt = new Date(Date.now() + ttlSeconds * 1000)
		.toISOString()
		.slice(0, 19)
		.replace("T", " ");
	try {
		await upsertMcpPaymentReservation(db, {
			id: `mcp-payment-reservation:${params.requirementId}`,
			requirementId: params.requirementId,
			organizationId,
			tediId: params.agent.callerIdentity?.tediId ?? null,
			appSlug: params.agent.appSlug,
			toolId: params.tool.toolId,
			accountId: null,
			policyId: params.policy.budget?.id ?? null,
			status: "reserved",
			protocol: "x402",
			mode: params.policy.mode ?? "mock",
			network: params.policy.network,
			asset: params.policy.asset ?? params.policy.currency ?? "USDC",
			currency: params.policy.currency ?? "USDC",
			amount: params.policy.amount,
			recipient: params.policy.recipient,
			resource: params.requirements.resource.url,
			expiresAt,
			metadata: toJsonRecord({
				paymentRequestId: params.paymentRequestId,
				appId: params.agent.appId,
				toolRowId: params.tool.id,
				budgetPolicy: params.policy.budget,
			}),
		});
	} catch (err) {
		log.warn("Payment reservation failed", {
			event: "payments.reservation_failed",
			appId: params.agent.appId,
			toolName: params.tool.toolId,
			paymentRequirementId: params.requirementId,
			outcome: "unavailable",
			error: contentFreeMcpException(err),
		});
	}
}

async function updatePaymentReservationForEvent(params: {
	db: DbClient;
	agent: ServerContext;
	requirementId: string;
	status: McpPaymentStatus;
	eventId: string;
	budgetDecision?: Record<string, unknown>;
}): Promise<void> {
	const organizationId = paymentOrganizationId(params.agent);
	if (!organizationId) return;
	const reservationStatus =
		params.status === "settled"
			? "settled"
			: params.status === "rejected"
				? "rejected"
				: null;
	if (!reservationStatus) return;

	try {
		await updateMcpPaymentReservationStatus(params.db, {
			requirementId: params.requirementId,
			organizationId,
			status: reservationStatus,
			settledEventId: params.status === "settled" ? params.eventId : null,
			metadata: params.budgetDecision
				? toJsonRecord({ budgetDecision: params.budgetDecision })
				: undefined,
		});
	} catch (err) {
		log.warn("Payment reservation update failed", {
			event: "payments.reservation_update_failed",
			appId: params.agent.appId,
			paymentRequirementId: params.requirementId,
			paymentEventId: params.eventId,
			outcome: "unavailable",
			error: contentFreeMcpException(err),
		});
	}
}
