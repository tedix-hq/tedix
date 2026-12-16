import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	and,
	asc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	sql,
	type SQL,
} from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { jsonRead, jsonType } from "../core-store/dialect";
import { osBlueprintRevisions as schemaOsBlueprintRevisions } from "../schema/os-workspaces";
import { tediObjectives as schemaTediObjectives } from "../schema/tedi-objectives";
import {
	workAttempts as schemaWorkAttempts,
	workEvidence as schemaWorkEvidence,
	workItems as schemaWorkItems,
} from "../schema/work-items";
import { iterateProjectsWithRecurringWork } from "./projects";
import { uncontractedChildWorkItem } from "./work-items/stale-delegation-sweep";

export interface WorkLegacyShapeReportRow {
	/** The legacy cohort counted. */
	check: string;
	/** The sweep inventory ids whose removal waits on this count. */
	inventory: string;
	count: number | null;
	/** Set when this count could not be read; the other counts still report. */
	error?: "read_failed" | "deadline";
}

const OPEN_WORK = ["proposed", "accepted"] as const;
const ACTIVE_ATTEMPT_STATES = ["queued", "running", "waiting", "retrying"];
const LEGACY_LANE_HOLD_REASON =
	"An earlier run already recorded a result for this version of the task, so no agent starts it again.";
const LEGACY_RECURRING_PRIORITIES = new Set(["medium", "critical"]);
const BLUEPRINT_PAGE = 200;

async function countRows(db: DbQueryClient, statement: SQL): Promise<number> {
	const [row] = (await db.all(statement)) as Array<{
		legacy_count: number | string | null;
	}>;
	return Number(row?.legacy_count ?? 0);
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
	const counts: Array<{
		check: string;
		inventory: string;
		read: () => Promise<number>;
	}> = [
		{
			check: "work_items.acceptance_contract.claims",
			inventory: "api-rpc-o12, db-42",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${jsonType(db, items.acceptanceContract, ["claims"])} IS NOT NULL`,
				),
		},
		{
			check: "work_items.metadata.executor",
			inventory: "api-rpc-o25",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${jsonType(db, items.metadata, ["executor"])} IS NOT NULL`,
				),
		},
		{
			check: "open work_items.metadata.runBlock capability without capability",
			inventory: "api-rpc-o24",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(
						openWork,
						sql`${jsonRead(db, items.metadata, ["runBlock", "kind"])} = 'capability'`,
						sql`coalesce(${jsonType(db, items.metadata, ["runBlock", "capability"])}, '') <> 'string'`,
					)}`,
				),
		},
		{
			check: "work_items.work_class NULL (all)",
			inventory: "db-21, db-20",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${isNull(items.workClass)}`,
				),
		},
		{
			check: "work_items.work_class NULL (open)",
			inventory: "db-21, db-20",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(openWork, isNull(items.workClass))}`,
				),
		},
		{
			check: "tedi_objectives.purpose_charter_id NULL",
			inventory: "db-20",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${objectives} WHERE ${isNull(objectives.purposeCharterId)}`,
				),
		},
		{
			check: "work_items.reviewer_lease_expires_at set",
			inventory: "db-43",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${isNotNull(items.reviewerLeaseExpiresAt)}`,
				),
		},
		{
			check: "work_items.admission_spec_revision = 'legacy'",
			inventory: "db-43",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${items.admissionSpecRevision} = 'legacy'`,
				),
		},
		{
			check: "held work_items with the legacy earlier-result lane hold",
			inventory: "db-35",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(
						eq(items.disposition, "accepted"),
						eq(items.dispatchState, "held"),
						sql`${jsonRead(db, items.metadata, ["laneDispatch", "reason"])} = ${LEGACY_LANE_HOLD_REASON}`,
					)}`,
				),
		},
		{
			check:
				"open work_items carrying retry history across a legacy hold (retryHoldReleasedAtVersion = version)",
			inventory: "db-35",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(
						openWork,
						sql`${jsonRead(db, items.metadata, ["retryHoldReleasedAtVersion"], "number")} = ${items.version}`,
					)}`,
				),
		},
		{
			check:
				"open work_items whose latest Attempt is an undated deferral (no notBefore or until)",
			inventory: "db-38",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(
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
					)}`,
				),
		},
		{
			check:
				"work_evidence repository_candidate_publication with the attempt-id claim key",
			inventory: "db-39",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${evidence} WHERE ${and(
						eq(evidence.kind, "repository_candidate_publication"),
						// The legacy key is `repository_candidate_publication:<attempt uuid>:<digest>`;
						// the current one carries a hex digest where the uuid has its dashes.
						sql`substr(${evidence.claimKey}, 1, 33) = 'repository_candidate_publication:'`,
						sql`substr(${evidence.claimKey}, 42, 1) = '-'`,
						sql`substr(${evidence.claimKey}, 70, 1) = ':'`,
					)}`,
				),
		},
		{
			check: "active work_attempts with NULL expires_at",
			inventory: "api-rpc-k9",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${attempts} WHERE ${and(
						// bound-params: fixed constant list of Attempt runtime states
						inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES as never),
						isNull(attempts.expiresAt),
					)}`,
				),
		},
		{
			check: "work_attempts with NULL expires_at (all)",
			inventory: "api-rpc-k9",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${attempts} WHERE ${isNull(attempts.expiresAt)}`,
				),
		},
		{
			check:
				"open work_items held by an unanswered retired runQuestion on the current version",
			inventory: "clients-14",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(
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
					)}`,
				),
		},
		{
			check: "work_attempts with a retired runQuestion (all)",
			inventory: "clients-14",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${attempts} WHERE ${jsonType(db, attempts.metadata, ["runQuestion"])} IS NOT NULL`,
				),
		},
		{
			check:
				"stale delegation sweep candidates (children without a task contract)",
			inventory: "db-45",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${uncontractedChildWorkItem(db)}`,
				),
		},
		{
			check: "projects.metadata.recurringWork[] on the old priority scale",
			inventory: "api-core-13",
			read: async () => {
				let legacy = 0;
				for await (const project of iterateProjectsWithRecurringWork(db)) {
					const templates = (
						project.metadata as { recurringWork?: unknown } | null
					)?.recurringWork;
					if (!Array.isArray(templates)) continue;
					for (const template of templates)
						if (
							isRecord(template) &&
							typeof template.priority === "string" &&
							LEGACY_RECURRING_PRIORITIES.has(template.priority)
						)
							legacy++;
				}
				return legacy;
			},
		},
	];
	const rows: WorkLegacyShapeReportRow[] = [];
	let complete = true;
	for (const count of counts) {
		if (Date.now() >= input.deadline) {
			complete = false;
			rows.push({
				check: count.check,
				inventory: count.inventory,
				count: null,
				error: "deadline",
			});
			continue;
		}
		try {
			rows.push({
				check: count.check,
				inventory: count.inventory,
				count: await count.read(),
			});
		} catch (error) {
			console.warn("[production-report] legacy shape count failed", {
				check: count.check,
				error: String((error as { cause?: unknown })?.cause ?? error),
			});
			complete = false;
			rows.push({
				check: count.check,
				inventory: count.inventory,
				count: null,
				error: "read_failed",
			});
		}
	}
	const blueprints = await countLegacyBlueprintRevisions(db, input.deadline);
	if (!blueprints.complete) complete = false;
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
	return { rows, complete };
}

/** Pages every stored blueprint revision and counts the retired keys its reader strips. */
async function countLegacyBlueprintRevisions(
	db: DbQueryClient,
	deadline: number,
): Promise<
	| { complete: true; claims: number; reviewPolicy: number }
	| { complete: false; error: "read_failed" | "deadline" }
> {
	const revisions = coreTable(db, schemaOsBlueprintRevisions);
	let claims = 0;
	let reviewPolicy = 0;
	let afterId: string | undefined;
	try {
		for (;;) {
			if (Date.now() >= deadline) return { complete: false, error: "deadline" };
			const page = await db
				.select({ id: revisions.id, definition: revisions.definition })
				.from(revisions)
				.where(afterId ? gt(revisions.id, afterId) : undefined)
				.orderBy(asc(revisions.id))
				.limit(BLUEPRINT_PAGE);
			for (const revision of page) {
				const definition: unknown =
					typeof revision.definition === "string"
						? JSON.parse(revision.definition)
						: revision.definition;
				const factory = isRecord(definition) ? definition.factory : null;
				if (!isRecord(factory)) continue;
				if (
					Array.isArray(factory.templates) &&
					factory.templates.some(
						(template) =>
							isRecord(template) &&
							isRecord(template.acceptanceContract) &&
							"claims" in template.acceptanceContract,
					)
				)
					claims++;
				if (
					isRecord(factory.maintenance) &&
					"reviewPolicy" in factory.maintenance
				)
					reviewPolicy++;
			}
			if (page.length < BLUEPRINT_PAGE)
				return { complete: true, claims, reviewPolicy };
			afterId = page.at(-1)?.id;
		}
	} catch (error) {
		console.warn("[production-report] blueprint revision count failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return { complete: false, error: "read_failed" };
	}
}
