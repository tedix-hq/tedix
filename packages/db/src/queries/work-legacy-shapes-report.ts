import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	and,
	asc,
	eq,
	getTableName,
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

interface LegacyCheck {
	check: string;
	inventory: string;
	where: SQL | undefined;
}

const OPEN_WORK = ["proposed", "accepted"] as const;
const ACTIVE_ATTEMPT_STATES = ["queued", "running", "waiting", "retrying"];
const LEGACY_LANE_HOLD_REASON =
	"An earlier run already recorded a result for this version of the task, so no agent starts it again.";
const LEGACY_RECURRING_PRIORITIES = new Set(["medium", "critical"]);
const BLUEPRINT_PAGE = 200;
const LEGACY_PAGE = 500;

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

/**
 * Walks the table once in primary-key pages and counts each check's rows.
 * One count over the whole table read every row in a single statement, which
 * can exceed the D1 time limit on a large organization (Work 73587a21).
 */
async function countInPages(
	db: DbQueryClient,
	table:
		| typeof schemaWorkItems
		| typeof schemaWorkAttempts
		| typeof schemaWorkEvidence
		| typeof schemaTediObjectives,
	checks: LegacyCheck[],
	deadline: number,
): Promise<WorkLegacyShapeReportRow[]> {
	const flags = Object.fromEntries(
		checks.map((check, index) => [
			`legacy_${index}`,
			sql<number>`CASE WHEN ${check.where} THEN 1 ELSE 0 END`,
		]),
	);
	const counts = checks.map(() => 0);
	const failed = (error: "read_failed" | "deadline") =>
		checks.map(({ check, inventory }) => ({
			check,
			inventory,
			count: null,
			error,
		}));
	// Every id sorts after '', so each page is a bounded index range.
	let afterId = "";
	try {
		for (;;) {
			if (Date.now() >= deadline) return failed("deadline");
			const page = (await db
				.select({ page_id: table.id, ...flags })
				.from(table as typeof schemaWorkItems)
				.where(gt(table.id, afterId))
				.orderBy(asc(table.id))
				.limit(LEGACY_PAGE)) as Array<Record<string, unknown>>;
			for (const row of page)
				for (const [index] of checks.entries())
					counts[index]! += Number(row[`legacy_${index}`] ?? 0);
			if (page.length < LEGACY_PAGE)
				return checks.map(({ check, inventory }, index) => ({
					check,
					inventory,
					count: counts[index]!,
				}));
			afterId = String(page.at(-1)?.page_id);
		}
	} catch (error) {
		console.warn("[production-report] legacy shape count failed", {
			table: getTableName(table),
			error: String((error as { cause?: unknown })?.cause ?? error),
		});
		return failed("read_failed");
	}
}

async function countLegacyRecurringPriorities(
	db: DbQueryClient,
	deadline: number,
): Promise<WorkLegacyShapeReportRow> {
	const check = "projects.metadata.recurringWork[] on the old priority scale";
	const inventory = "api-core-13";
	if (Date.now() >= deadline)
		return { check, inventory, count: null, error: "deadline" };
	try {
		let legacy = 0;
		for await (const project of iterateProjectsWithRecurringWork(db)) {
			const templates = (project.metadata as { recurringWork?: unknown } | null)
				?.recurringWork;
			if (!Array.isArray(templates)) continue;
			for (const template of templates)
				if (
					isRecord(template) &&
					typeof template.priority === "string" &&
					LEGACY_RECURRING_PRIORITIES.has(template.priority)
				)
					legacy++;
		}
		return { check, inventory, count: legacy };
	} catch (error) {
		console.warn("[production-report] legacy shape count failed", {
			check,
			error: String((error as { cause?: unknown })?.cause ?? error),
		});
		return { check, inventory, count: null, error: "read_failed" };
	}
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
