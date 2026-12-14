import {
	and,
	eq,
	gte,
	inArray,
	isNotNull,
	lte,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	routingCalibrationAdjustments as d1RoutingCalibrationAdjustments,
	routingDecisions as d1RoutingDecisions,
	type RoutingCalibrationAdjustmentRow,
} from "../schema/routing-mode";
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

/**
 * Open Work Items the calibration job filed before it corrected estimates
 * itself, with the calibration key each one carries.
 */
export async function listOpenRoutingCalibrationProposals(
	db: DbQueryClient,
	organizationId: string,
) {
	const items = coreTable(db, d1WorkItems);
	return db
		.select({
			id: items.id,
			version: items.version,
			key: sql<
				string | null
			>`${jsonRead(db, items.metadata, ["calibrationKey"])}`.as(
				"calibration_key",
			),
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, organizationId),
				inArray(items.disposition, ["proposed", "accepted"]),
				eq(jsonRead(db, items.metadata, ["source"]), "routing-calibration"),
			),
		);
}

/** Where no later row for the same organization, route and kind of Work exists. */
function latestAdjustment(table: typeof d1RoutingCalibrationAdjustments) {
	return sql`not exists (select 1 from ${table} later_adjustment
		where later_adjustment.organization_id = ${table.organizationId}
			and later_adjustment.work_kind = ${table.workKind}
			and later_adjustment.route = ${table.route}
			and (later_adjustment.created_at > ${table.createdAt}
				or (later_adjustment.created_at = ${table.createdAt}
					and later_adjustment.id > ${table.id})))`;
}

/** Every organization's latest calibration adjustment per route and kind of Work. */
export async function listCurrentRoutingCalibrationAdjustments(
	db: DbQueryClient,
) {
	const adjustments = coreTable(db, d1RoutingCalibrationAdjustments);
	return db
		.select({
			organizationId: adjustments.organizationId,
			route: adjustments.route,
			workKind: adjustments.workKind,
			action: adjustments.action,
			offset: adjustments.offset,
			createdAt: adjustments.createdAt,
		})
		.from(adjustments)
		.where(latestAdjustment(adjustments));
}

/** Current nonzero calibration offsets for one kind of Work, keyed by route. */
export async function readRoutingCalibrationOffsets(
	db: DbQueryClient,
	params: { organizationId: string; workKind: string },
): Promise<Map<string, number>> {
	const adjustments = coreTable(db, d1RoutingCalibrationAdjustments);
	const rows = await db
		.select({ route: adjustments.route, offset: adjustments.offset })
		.from(adjustments)
		.where(
			and(
				eq(adjustments.organizationId, params.organizationId),
				eq(adjustments.workKind, params.workKind),
				latestAdjustment(adjustments),
			),
		);
	return new Map(
		rows
			.filter((row) => row.offset !== 0)
			.map((row) => [row.route, row.offset]),
	);
}

/** Append one calibration change; earlier rows stay as its history. */
export async function insertRoutingCalibrationAdjustment(
	db: DbQueryClient,
	row: RoutingCalibrationAdjustmentRow,
) {
	await db.insert(coreTable(db, d1RoutingCalibrationAdjustments)).values(row);
}
