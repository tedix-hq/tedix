import {
	and,
	asc,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	lte,
	notInArray,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { coreStore, jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	routingCalibrationAdjustments as d1RoutingCalibrationAdjustments,
	routingDecisions as d1RoutingDecisions,
	type RoutingCalibrationAdjustmentRow,
} from "../schema/routing-mode";
import { workAttemptOutcomes as d1WorkAttemptOutcomes } from "../schema/work-attempts";
import { workItems as d1WorkItems } from "../schema/work-items";
import { outcomeFailureAttribution } from "./work-items/attempt-failure-attribution";

/** Organizations with a pick in the window. */
export async function listRoutingCalibrationOrganizations(
	db: DbQueryClient,
	params: { since: string; until: string },
) {
	const decisions = coreTable(db, d1RoutingDecisions);
	const rows = await db
		.selectDistinct({ organizationId: decisions.organizationId })
		.from(decisions)
		.where(
			and(
				eq(decisions.status, "ok"),
				gte(decisions.createdAt, params.since),
				lte(decisions.createdAt, params.until),
			),
		);
	return rows.map((row) => row.organizationId);
}

/** The fields of the chosen route that calibration reads, as recorded on the pick. */
export interface RoutingCalibrationChoice {
	key: string;
	tool: string;
	model: string | null;
	effort: string | null;
	expectedSuccess: number | null;
	uncalibratedSuccess: number | null;
	calibrationOffset: number | null;
}

const CHOICE_FIELDS = [
	"key",
	"tool",
	"model",
	"effort",
	"expectedSuccess",
	"uncalibratedSuccess",
	"calibrationOffset",
] as const;

/**
 * The chosen route's entry from the decision's scoring, reduced to the fields
 * calibration reads. The full decision detail carries every offered route with
 * its allowance and diagnostics; reading it whole for a month of picks
 * exhausts a Worker's memory.
 */
function chosenChoice(db: DbQueryClient, detail: SQLWrapper): SQL {
	if (coreStore(db) === "postgres") {
		const fields = sql.join(
			CHOICE_FIELDS.map((field) =>
				sql.raw(`'${field}', choice.value -> '${field}'`),
			),
			sql`, `,
		);
		return sql`(SELECT jsonb_build_object(${fields})
			FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${jsonRead(db, detail, ["scoring", "choices"], "json")}) = 'array'
				THEN ${jsonRead(db, detail, ["scoring", "choices"], "json")} ELSE '[]'::jsonb END) AS choice(value)
			WHERE choice.value ->> 'key' = ${jsonRead(db, detail, ["scoring", "chosen"])}
			LIMIT 1)`;
	}
	const fields = sql.join(
		CHOICE_FIELDS.map((field) =>
			sql.raw(`'${field}', json_extract(choice.value, '$.${field}')`),
		),
		sql`, `,
	);
	return sql`(SELECT json_object(${fields})
		FROM json_each(${jsonRead(db, detail, ["scoring", "choices"])}) AS choice
		WHERE json_extract(choice.value, '$.key') = ${jsonRead(db, detail, ["scoring", "chosen"])}
		LIMIT 1)`;
}

/**
 * One page of an organization's picks in the window, oldest first, each with
 * only its chosen route. Pass the last row's `createdAt` and `id` as `after`
 * for the next page.
 */
export async function listRoutingCalibrationPickPage(
	db: DbQueryClient,
	params: {
		organizationId: string;
		since: string;
		until: string;
		after?: { createdAt: string; id: string };
		limit: number;
	},
) {
	const decisions = coreTable(db, d1RoutingDecisions);
	const rows = await db
		.select({
			id: decisions.id,
			createdAt: decisions.createdAt,
			choice: sql<unknown>`${chosenChoice(db, decisions.detail)}`.as(
				"chosen_choice",
			),
		})
		.from(decisions)
		.where(
			and(
				eq(decisions.organizationId, params.organizationId),
				eq(decisions.status, "ok"),
				isNotNull(decisions.detail),
				gte(decisions.createdAt, params.since),
				lte(decisions.createdAt, params.until),
				params.after
					? or(
							gt(decisions.createdAt, params.after.createdAt),
							and(
								eq(decisions.createdAt, params.after.createdAt),
								gt(decisions.id, params.after.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(asc(decisions.createdAt), asc(decisions.id))
		.limit(params.limit);
	return rows.map((row) => ({
		id: row.id,
		createdAt: row.createdAt,
		choice: (typeof row.choice === "string"
			? JSON.parse(row.choice)
			: row.choice) as RoutingCalibrationChoice | null,
	}));
}

/**
 * Settled Attempts finished in the window, keyed by the routing decision that
 * picked them, with the failure attribution route scoring also reads.
 */
export async function listRoutingCalibrationAttempts(
	db: DbQueryClient,
	params: { organizationId: string; since: string; until: string },
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	return db
		.select({
			decisionId: sql<string>`${jsonRead(db, outcomes.metadata, ["routing", "decisionId"])}`,
			organizationId: outcomes.orgId,
			workKind: outcomes.workKind,
			outcome: outcomes.outcome,
			reworkedAt: outcomes.reworkedAt,
			failureAttribution: outcomeFailureAttribution(db, outcomes).as(
				"failure_attribution",
			),
		})
		.from(outcomes)
		.where(
			and(
				eq(outcomes.orgId, params.organizationId),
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
