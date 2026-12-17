import { DYNAMIC_WORKER_PROVIDER } from "@tedix/api-contract/utils/credit-pricing";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	sqliteIndexHint,
} from "../../core-store/dialect";
import { withinStatementBudget } from "../../core-store/statement-budget";
import {
	billingUsageCharges as schemaBillingUsageCharges,
	billingUsageReservations as schemaBillingUsageReservations,
} from "../../schema/billing-usage";

export type RunCreditTotal = { credits: number; chargeCount: number };

type RunCreditParams = {
	organizationId: string;
	runIds: readonly string[];
	workspaceChat?: { workspaceId: string; periodStart: string };
};

/**
 * Tedix credits recorded for AI calls of `runIds`, per run, from each call's
 * settled charge. A pre-wallet charge names its run through its D1
 * reservation; a wallet-settled charge carries the run and the hold's request
 * metadata itself. Runs with no charge are left out: absent is never a known
 * zero.
 */
export async function sumRunCreditsByRun(
	db: DbClient,
	input: RunCreditParams,
	budgetMs?: number,
): Promise<Map<string, RunCreditTotal>> {
	const byRun = new Map<string, RunCreditTotal>();
	const workspaceChat = input.workspaceChat;
	const charge = coreTable(db, schemaBillingUsageCharges);
	const reservation = coreTable(db, schemaBillingUsageReservations);
	const runId = sql<
		string | null
	>`COALESCE(${reservation.runId}, ${jsonRead(db, charge.metadata, ["runId"])})`;
	const requestField = (field: string) =>
		sql`COALESCE(${jsonRead(db, reservation.metadata, [field])}, ${jsonRead(db, charge.metadata, ["reservation", field])})`;
	const chargeRunId = sql<string>`${jsonRead(db, charge.metadata, ["runId"])}`;
	// The run IDs bind as one set in each branch, so one read covers them all.
	const runIds = [...new Set(input.runIds)];
	const reservations = db
		.select({ id: reservation.id })
		.from(reservation)
		.where(
			and(
				eq(reservation.organizationId, input.organizationId),
				anyIds(db, reservation.runId, runIds),
			),
		);
	const matched = db
		.select({
			runId: runId.as("effective_run_id"),
			credits: charge.credits,
			chargeId: charge.id,
		})
		.from(charge)
		.leftJoin(
			reservation,
			and(
				eq(reservation.id, charge.reservationId),
				eq(reservation.organizationId, charge.organizationId),
			),
		)
		.where(
			and(
				// Keep the outer tenant guard out of index selection: the OR
				// branches seek by reservation or wallet run, never the whole org.
				sql`${sqliteIndexHint(db, charge.organizationId)} = ${input.organizationId}`,
				or(
					// bound-params: SQL subquery; its run IDs bind as one set.
					inArray(charge.reservationId, reservations),
					and(
						eq(charge.organizationId, input.organizationId),
						anyIds(db, chargeRunId, runIds),
					),
				),
				sql`${charge.provider} <> ${DYNAMIC_WORKER_PROVIDER}`,
				anyIds(db, runId, runIds),
				workspaceChat
					? and(
							// Filter the period after seeking runs, not via an org-period scan.
							sql`${sqliteIndexHint(db, charge.occurredAt)} >= ${workspaceChat.periodStart}`,
							sql`${requestField("source")} = 'workspace_chat'`,
							sql`${requestField("workspaceId")} = ${workspaceChat.workspaceId}`,
						)
					: undefined,
			),
		)
		.as("matched");
	const query = db
		.select({
			runId: matched.runId,
			credits: sql<number>`coalesce(sum(${matched.credits}), 0)`.as("credits"),
			chargeCount: sql<number>`count(${matched.chargeId})`.as("charge_count"),
		})
		.from(matched)
		.groupBy(matched.runId);
	const rows = await withinStatementBudget(db, query, budgetMs);
	for (const row of rows) {
		if (!row.runId) continue;
		byRun.set(row.runId, {
			credits: Number(row.credits ?? 0),
			chargeCount: Number(row.chargeCount ?? 0),
		});
	}
	return byRun;
}

/** Tedix credits recorded for AI calls of all `runIds`, summed. */
export async function sumRunCredits(
	db: DbClient,
	input: RunCreditParams,
): Promise<RunCreditTotal> {
	let credits = 0;
	let chargeCount = 0;
	for (const total of (await sumRunCreditsByRun(db, input)).values()) {
		credits += total.credits;
		chargeCount += total.chargeCount;
	}
	return { credits, chargeCount };
}
