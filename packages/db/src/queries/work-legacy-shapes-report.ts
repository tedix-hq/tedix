import {
	and,
	eq,
	inArray,
	isNotNull,
	isNull,
	sql,
	type SQL,
} from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { jsonRead, jsonType } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { tediObjectives as schemaTediObjectives } from "../schema/tedi-objectives";
import { workAttempts as schemaWorkAttempts } from "../schema/work-attempts";
import { workEvidence as schemaWorkEvidence } from "../schema/work-evidence";
import { workItems as schemaWorkItems } from "../schema/work-items";
import type { WorkLegacyShapeReportRow } from "./production-reports";
import { uncontractedChildWorkItem } from "./work-items/stale-delegation-sweep";
import {
	ACTIVE_ATTEMPT_STATES,
	countInPages,
	countLegacyBlueprintRevisions,
	countLegacyRecurringPriorities,
	LEGACY_LANE_HOLD_REASON,
	OPEN_WORK,
} from "./work-legacy-shapes-counters";

export interface LegacyCheck {
	check: string;
	inventory: string;
	where: SQL | undefined;
}

/**
 * Counts of every stored legacy Work shape that a compatibility path still
 * reads (Work 7fb79539): rows only an old writer produced, which a data
 * migration must rewrite before the reader goes. Counts only; returns no row.
 */
export async function readWorkLegacyShapesReport(
	db: DbQueryClient,
	input: { deadline: number },
): Promise<{ rows: WorkLegacyShapeReportRow[]; complete: boolean }> {
	const items = coreTable(db, schemaWorkItems);
	const attempts = coreTable(db, schemaWorkAttempts);
	const evidence = coreTable(db, schemaWorkEvidence);
	const objectives = coreTable(db, schemaTediObjectives);
	const openWork = inArray(items.disposition, [...OPEN_WORK]);
	const itemChecks: LegacyCheck[] = [
		{
			check: "work_items.acceptance_contract.claims",
			inventory: "api-rpc-o12, db-42",
			where: sql`${jsonType(db, items.acceptanceContract, ["claims"])} IS NOT NULL`,
		},
		{
			check: "work_items.metadata.executor",
			inventory: "api-rpc-o25",
			where: sql`${jsonType(db, items.metadata, ["executor"])} IS NOT NULL`,
		},
		{
			check: "open work_items.metadata.runBlock capability without capability",
			inventory: "api-rpc-o24",
			where: and(
				openWork,
				sql`${jsonRead(db, items.metadata, ["runBlock", "kind"])} = 'capability'`,
				sql`coalesce(${jsonType(db, items.metadata, ["runBlock", "capability"])}, '') <> 'string'`,
			),
		},
		{
			check: "work_items.work_class NULL (all)",
			inventory: "db-21, db-20",
			where: isNull(items.workClass),
		},
		{
			check: "work_items.work_class NULL (open)",
			inventory: "db-21, db-20",
			where: and(openWork, isNull(items.workClass)),
		},
		{
			check: "work_items.reviewer_lease_expires_at set",
			inventory: "db-43",
			where: isNotNull(items.reviewerLeaseExpiresAt),
		},
		{
			check: "work_items.admission_spec_revision = 'legacy'",
			inventory: "db-43",
			where: eq(items.admissionSpecRevision, "legacy"),
		},
		{
			check: "held work_items with the legacy earlier-result lane hold",
			inventory: "db-35",
			where: and(
				eq(items.disposition, "accepted"),
				eq(items.dispatchState, "held"),
				sql`${jsonRead(db, items.metadata, ["laneDispatch", "reason"])} = ${LEGACY_LANE_HOLD_REASON}`,
			),
		},
		{
			check:
				"open work_items carrying retry history across a legacy hold (retryHoldReleasedAtVersion = version)",
			inventory: "db-35",
			where: and(
				openWork,
				sql`${jsonRead(db, items.metadata, ["retryHoldReleasedAtVersion"], "number")} = ${items.version}`,
			),
		},
		{
			check:
				"open work_items whose latest Attempt is an undated deferral (no notBefore or until)",
			inventory: "db-38",
			where: and(
				openWork,
				sql`EXISTS (
					SELECT 1 FROM ${attempts} AS deferred_attempt
					WHERE deferred_attempt.org_id = ${items.orgId}
						AND deferred_attempt.work_item_id = ${items.id}
						AND deferred_attempt.outcome = 'cancelled'
						AND ${jsonRead(db, sql`deferred_attempt.metadata`, ["laneResult", "outcome"])} = 'deferred'
						AND coalesce(${jsonType(db, sql`deferred_attempt.metadata`, ["laneResult", "notBefore"])}, '') <> 'string'
						AND coalesce(${jsonType(db, sql`deferred_attempt.metadata`, ["laneResult", "until"])}, '') <> 'string'
						AND deferred_attempt.attempt_number = (
							SELECT max(latest.attempt_number) FROM ${attempts} AS latest
							WHERE latest.org_id = ${items.orgId} AND latest.work_item_id = ${items.id}
						)
				)`,
			),
		},
		{
			check:
				"open work_items held by an unanswered retired runQuestion on the current version",
			inventory: "clients-14",
			where: and(
				openWork,
				sql`EXISTS (
					SELECT 1 FROM ${attempts} AS question_attempt
					WHERE question_attempt.org_id = ${items.orgId}
						AND question_attempt.work_item_id = ${items.id}
						AND question_attempt.outcome = 'cancelled'
						AND ${jsonType(db, sql`question_attempt.metadata`, ["runQuestion"])} = 'object'
						AND ${jsonRead(db, sql`question_attempt.metadata`, ["dispatchVersion"], "number")} = ${items.version}
						AND coalesce(${jsonRead(db, items.metadata, ["questionContinuation", "attemptId"])}, '') <> question_attempt.id
				)`,
			),
		},
		{
			check:
				"stale delegation sweep candidates (children without a task contract)",
			inventory: "db-45",
			where: uncontractedChildWorkItem(db),
		},
	];
	const attemptChecks: LegacyCheck[] = [
		{
			check: "active work_attempts with NULL expires_at",
			inventory: "api-rpc-k9",
			where: and(
				// bound-params: fixed constant list of Attempt runtime states
				inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES as never),
				isNull(attempts.expiresAt),
			),
		},
		{
			check: "work_attempts with NULL expires_at (all)",
			inventory: "api-rpc-k9",
			where: isNull(attempts.expiresAt),
		},
		{
			check: "work_attempts with a retired runQuestion (all)",
			inventory: "clients-14",
			where: sql`${jsonType(db, attempts.metadata, ["runQuestion"])} IS NOT NULL`,
		},
	];
	const evidenceChecks: LegacyCheck[] = [
		{
			check:
				"work_evidence repository_candidate_publication with the attempt-id claim key",
			inventory: "db-39",
			where: and(
				eq(evidence.kind, "repository_candidate_publication"),
				// The legacy key is `repository_candidate_publication:<attempt uuid>:<digest>`;
				// the current one carries a hex digest where the uuid has its dashes.
				sql`substr(${evidence.claimKey}, 1, 33) = 'repository_candidate_publication:'`,
				sql`substr(${evidence.claimKey}, 42, 1) = '-'`,
				sql`substr(${evidence.claimKey}, 70, 1) = ':'`,
			),
		},
	];
	const rows = [
		...(await countInPages(db, items, itemChecks, input.deadline)),
		...(await countInPages(db, attempts, attemptChecks, input.deadline)),
		...(await countInPages(db, evidence, evidenceChecks, input.deadline)),
		...(await countInPages(
			db,
			objectives,
			[
				{
					check: "tedi_objectives.purpose_charter_id NULL",
					inventory: "db-20",
					where: isNull(objectives.purposeCharterId),
				},
			],
			input.deadline,
		)),
	];
	rows.push(await countLegacyRecurringPriorities(db, input.deadline));
	const blueprints = await countLegacyBlueprintRevisions(db, input.deadline);
	rows.push(
		{
			check:
				"os_blueprint_revisions with factory.templates[].acceptanceContract.claims",
			inventory: "api-core-35",
			count: blueprints.complete ? blueprints.claims : null,
			...(blueprints.complete ? {} : { error: blueprints.error }),
		},
		{
			check: "os_blueprint_revisions with factory.maintenance.reviewPolicy",
			inventory: "mcp-22",
			count: blueprints.complete ? blueprints.reviewPolicy : null,
			...(blueprints.complete ? {} : { error: blueprints.error }),
		},
	);
	return { rows, complete: rows.every((row) => !row.error) };
}
