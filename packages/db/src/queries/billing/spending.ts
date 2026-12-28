import { DYNAMIC_WORKER_PROVIDER } from "@tedix/api-contract/utils/credit-pricing";
import { and, eq, inArray, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import { pgTextArray } from "../../core-store/pg-sql";
import { withinStatementBudget } from "../../core-store/statement-budget";
import {
	billingUsageCharges as charge,
	billingUsageReservations as reservation,
} from "../../schema-pg/tables/billing";

export type RunCreditTotal = { credits: number; chargeCount: number };

type RunCreditParams = {
	organizationId: string;
	runIds: readonly string[];
	workspaceChat?: { workspaceId: string; periodStart: string };
};

/**
 * Tedix credits recorded for AI calls of `runIds`, per run, from each call's
 * settled charge. A pre-wallet charge names its run through its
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
	const runId = sql<
		string | null
	>`COALESCE(${reservation.runId}, ${charge.metadata} #>> '{runId}'::text[])`;
	const requestField = (field: string) =>
		sql`COALESCE(${reservation.metadata} ->> ${field}, ${charge.metadata} #>> ${pgTextArray(["reservation", field])}::text[])`;
	// The run IDs bind as one set in each branch, so one read covers them all.
	const runIds = pgTextArray([...new Set(input.runIds)]);
	const matchesRun = (run: SQLWrapper) => sql`${run} = ANY(${runIds}::text[])`;
	const reservations = db
		.select({ id: reservation.id })
		.from(reservation)
		.where(
			and(
				eq(reservation.organizationId, input.organizationId),
				matchesRun(reservation.runId),
			),
		);
	const walletRun = (organizationId: SQLWrapper, metadata: SQLWrapper) =>
		and(
			sql`${organizationId} = ${input.organizationId}`,
			matchesRun(sql`${metadata} #>> '{runId}'::text[]`),
		);
	// Postgres cannot combine a subquery IN with an index OR, so it scanned
	// every charge of the organization's period (about 780,000 rows per call,
	// 18 Dec 2026). Each branch seeks its own index and only the union is read.
	const candidate = alias(charge, "run_charge");
	// bound-params: SQL subqueries; their run IDs bind as one set.
	const runCharges = inArray(
		charge.id,
		db
			.select({ id: candidate.id })
			.from(candidate)
			// bound-params: SQL subquery.
			.where(inArray(candidate.reservationId, reservations))
			.unionAll(
				db
					.select({ id: candidate.id })
					.from(candidate)
					.where(walletRun(candidate.organizationId, candidate.metadata)),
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
				eq(charge.organizationId, input.organizationId),
				runCharges,
				sql`${charge.provider} <> ${DYNAMIC_WORKER_PROVIDER}`,
				matchesRun(runId),
				workspaceChat
					? and(
							// Filter the period after seeking runs, not via an org-period scan.
							sql`${charge.occurredAt} >= ${workspaceChat.periodStart}`,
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
