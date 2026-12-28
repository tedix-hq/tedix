/**
 * Budget-guarded MCP payment settlement and the settled-spend sum behind
 * payment budgets.
 */

import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { mcpPaymentEvents } from "../schema-pg/tables/mcp";
import { type NewMcpPaymentEvent } from "../schema/mcp-payments";
import { createdAtGte, realAmount } from "./mcp-payments-sql";

export interface McpSettlementBudgetGuard {
	/** Budget ceiling for the window, decimal string. */
	maxAmount: string;
	/** Inclusive lower bound of the budget window. */
	since: string;
	toolId?: string;
	tediId?: string;
	userId?: string;
}

/**
 * Insert a settled payment event only while the window's settled spend plus
 * this event's amount stays within the budget ceiling. Lock the budget scope before the insert in
 * the same batch. Returns false when the guard rejected the insert.
 */
export async function insertSettledMcpPaymentEventWithinBudget(
	db: DbClient,
	event: NewMcpPaymentEvent,
	guard: McpSettlementBudgetGuard,
): Promise<boolean> {
	if (!event.organizationId) {
		throw new Error(
			"organizationId is required for a budget-guarded settlement",
		);
	}
	const e = mcpPaymentEvents;
	// SUM without GROUP BY yields exactly one row, so the insert selects from
	// the window total and the budget check stays in the same statement.
	const window = db
		.select({
			spent: sql<number>`COALESCE(SUM(${realAmount(e.amount)}), 0)`.as("spent"),
		})
		.from(e)
		.where(
			and(
				eq(e.organizationId, event.organizationId),
				sql`${e.status} = 'settled'`,
				eq(e.settled, true),
				eq(e.appSlug, event.appSlug),
				eq(e.currency, event.currency ?? "USDC"),
				eq(e.network, event.network),
				createdAtGte(e.createdAt, guard.since),
				guard.toolId ? eq(e.toolId, guard.toolId) : undefined,
				guard.tediId ? eq(e.tediId, guard.tediId) : undefined,
				guard.userId ? eq(e.userId, guard.userId) : undefined,
			),
		)
		.as("budget_window");

	const insert = db
		.insert(e)
		.select(
			db
				.select({
					id: sql`${event.id}`.as("id"),
					requirementId: sql`${event.requirementId}`.as("requirement_id"),
					eventType: sql`${event.eventType}`.as("event_type"),
					status: sql`${event.status}`.as("status"),
					protocol: sql`${event.protocol ?? "x402"}`.as("protocol"),
					mode: sql`${event.mode ?? "mock"}`.as("mode"),
					network: sql`${event.network}`.as("network"),
					asset: sql`${event.asset ?? null}`.as("asset"),
					currency: sql`${event.currency ?? null}`.as("currency"),
					amount: sql`${event.amount}`.as("amount"),
					recipient: sql`${event.recipient}`.as("recipient"),
					resource: sql`${event.resource ?? null}`.as("resource"),
					appId: sql`${event.appId ?? null}`.as("app_id"),
					appSlug: sql`${event.appSlug}`.as("app_slug"),
					organizationId: sql`${event.organizationId}`.as("organization_id"),
					toolRowId: sql`${event.toolRowId ?? null}`.as("tool_row_id"),
					toolId: sql`${event.toolId}`.as("tool_id"),
					tediId: sql`${event.tediId ?? null}`.as("tedi_id"),
					userId: sql`${event.userId ?? null}`.as("user_id"),
					clientId: sql`${event.clientId ?? null}`.as("client_id"),
					authType: sql`${event.authType ?? null}`.as("auth_type"),
					traceId: sql`${event.traceId ?? null}`.as("trace_id"),
					toolArgsHash: sql`${event.toolArgsHash ?? null}`.as("tool_args_hash"),
					settled: sql`${event.settled ?? false}::boolean`.as("settled"),
					requirements:
						sql`${sql.param(event.requirements ?? null, e.requirements)}::jsonb`.as(
							"requirements",
						),
					paymentProof:
						sql`${sql.param(event.paymentProof ?? null, e.paymentProof)}::jsonb`.as(
							"payment_proof",
						),
					paymentResponse:
						sql`${sql.param(event.paymentResponse ?? null, e.paymentResponse)}::jsonb`.as(
							"payment_response",
						),
					budgetPolicy:
						sql`${sql.param(event.budgetPolicy ?? null, e.budgetPolicy)}::jsonb`.as(
							"budget_policy",
						),
					budgetDecision:
						sql`${sql.param(event.budgetDecision ?? null, e.budgetDecision)}::jsonb`.as(
							"budget_decision",
						),
					decisionRationale: sql`${event.decisionRationale ?? null}`.as(
						"decision_rationale",
					),
					auditEventId: sql`${event.auditEventId ?? null}`.as("audit_event_id"),
					rationaleRecordId: sql`${event.rationaleRecordId ?? null}`.as(
						"rationale_record_id",
					),
				})
				.from(window)
				.where(
					sql`${window.spent} + ${realAmount(sql`${event.amount}`)} <= ${realAmount(sql`${guard.maxAmount}`)}`,
				),
		)
		.returning({ id: e.id });

	// Lock before the INSERT's READ COMMITTED snapshot, even for an empty ledger.
	// Omit optional filters and since so overlapping budget windows share a lock.
	const lockKey = JSON.stringify([
		"mcp-payment-budget",
		event.organizationId,
		event.appSlug,
		event.currency ?? "USDC",
		event.network,
	]);
	const lock = db
		.select({
			lock: sql`pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
		})
		.from(sql`(select 1) as budget_lock`);
	const [, rows] = await db.batch([lock, insert]);
	return rows.length > 0;
}
export async function sumSettledMcpPaymentAmount(
	db: DbClient,
	params: {
		organizationId: string;
		appSlug: string;
		currency: string;
		network: string;
		since: string;
		toolId?: string;
		tediId?: string;
		userId?: string;
	},
): Promise<number> {
	if (!params.organizationId) {
		throw new Error(
			"organizationId is required when summing MCP payment budget spend",
		);
	}

	const conditions = [
		eq(mcpPaymentEvents.organizationId, params.organizationId),
		eq(mcpPaymentEvents.status, "settled"),
		eq(mcpPaymentEvents.settled, true),
		eq(mcpPaymentEvents.appSlug, params.appSlug),
		eq(mcpPaymentEvents.currency, params.currency),
		eq(mcpPaymentEvents.network, params.network),
		createdAtGte(mcpPaymentEvents.createdAt, params.since),
	];

	if (params.toolId) {
		conditions.push(eq(mcpPaymentEvents.toolId, params.toolId));
	}
	if (params.tediId) {
		conditions.push(eq(mcpPaymentEvents.tediId, params.tediId));
	}
	if (params.userId) {
		conditions.push(eq(mcpPaymentEvents.userId, params.userId));
	}

	const [row] = await db
		.select({
			spent: sql<number>`COALESCE(SUM(${realAmount(mcpPaymentEvents.amount)}), 0)`,
		})
		.from(mcpPaymentEvents)
		.where(and(...conditions));

	return Number(row?.spent ?? 0);
}
