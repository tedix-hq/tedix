import {
	and,
	eq,
	gte,
	inArray,
	isNotNull,
	lte,
	ne,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { routingDecisions as d1RoutingDecisions } from "../schema/routing-mode";
import {
	workAttemptOutcomes as d1WorkAttemptOutcomes,
	workAttempts as d1WorkAttempts,
	workItems as d1WorkItems,
} from "../schema/work-items";

/** Picks made in the window, with the decision detail that carries each prediction. */
export async function listRoutingCalibrationPicks(
	db: DbQueryClient,
	params: { since: string; until: string },
) {
	const decisions = coreTable(db, d1RoutingDecisions);
	return db
		.select({
			id: decisions.id,
			organizationId: decisions.organizationId,
			detail: decisions.detail,
		})
		.from(decisions)
		.where(
			and(
				eq(decisions.status, "ok"),
				isNotNull(decisions.detail),
				gte(decisions.createdAt, params.since),
				lte(decisions.createdAt, params.until),
			),
		);
}

/**
 * Settled Attempts finished in the window, keyed by the routing decision that
 * picked them. Infrastructure failures come from the original Attempt.
 */
export async function listRoutingCalibrationAttempts(
	db: DbQueryClient,
	params: { since: string; until: string },
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const attempts = coreTable(db, d1WorkAttempts);
	const infrastructureFailure = db
		.select({ one: sql`1` })
		.from(attempts)
		.where(
			and(
				eq(attempts.id, outcomes.attemptId),
				eq(attempts.orgId, outcomes.orgId),
				eq(attempts.workItemId, outcomes.workItemId),
				or(
					inArray(jsonRead(db, attempts.metadata, ["failureSource"]), [
						"runner",
						"tedix",
					]),
					eq(jsonRead(db, attempts.metadata, ["failureClass"]), "environment"),
					eq(
						jsonRead(
							db,
							attempts.metadata,
							["routing", "capacityRefused"],
							"boolean",
						),
						true,
					),
				),
			),
		);
	return db
		.select({
			decisionId: sql<string>`${jsonRead(db, outcomes.metadata, ["routing", "decisionId"])}`,
			organizationId: outcomes.orgId,
			workKind: outcomes.workKind,
			outcome: outcomes.outcome,
			reworkedAt: outcomes.reworkedAt,
			infrastructureFailure:
				sql<boolean>`exists(${infrastructureFailure})`.mapWith(Boolean),
		})
		.from(outcomes)
		.where(
			and(
				gte(outcomes.finishedAt, params.since),
				lte(outcomes.finishedAt, params.until),
				isNotNull(jsonRead(db, outcomes.metadata, ["routing", "decisionId"])),
				notInArray(outcomes.outcome, ["cancelled", "expired"]),
			),
		);
}

/** Calibration keys of Work Items still open for this organization. */
export async function listOpenRoutingCalibrationKeys(
	db: DbQueryClient,
	organizationId: string,
): Promise<Set<string>> {
	const items = coreTable(db, d1WorkItems);
	const key = sql<string>`${jsonRead(db, items.metadata, ["calibrationKey"])}`;
	const rows = await db
		.select({ key: key.as("calibration_key") })
		.from(items)
		.where(
			and(
				eq(items.orgId, organizationId),
				or(
					eq(items.disposition, "proposed"),
					eq(items.disposition, "accepted"),
				),
				isNotNull(key),
				ne(key, ""),
			),
		);
	return new Set(rows.map((row) => row.key));
}
