import { isRecord } from "@tedix/api-contract/utils/is-record";
import { asc, getTableName, gt, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { osBlueprintRevisions as schemaOsBlueprintRevisions } from "../schema/os-blueprints";
import type { tediObjectives as schemaTediObjectives } from "../schema/tedi-objectives";
import type { workAttempts as schemaWorkAttempts } from "../schema/work-attempts";
import type { workEvidence as schemaWorkEvidence } from "../schema/work-evidence";
import type { workItems as schemaWorkItems } from "../schema/work-items";
import type { WorkLegacyShapeReportRow } from "./production-reports";
import { iterateProjectsWithRecurringWork } from "./projects/recurring-work";
import type { LegacyCheck } from "./work-legacy-shapes-report";

export const OPEN_WORK = ["proposed", "accepted"] as const;
export const ACTIVE_ATTEMPT_STATES = [
	"queued",
	"running",
	"waiting",
	"retrying",
];
export const LEGACY_LANE_HOLD_REASON =
	"An earlier run already recorded a result for this version of the task, so no agent starts it again.";
const LEGACY_RECURRING_PRIORITIES = new Set(["medium", "critical"]);
const BLUEPRINT_PAGE = 200;
const LEGACY_PAGE = 500;

/**
 * Walks the table once in primary-key pages and counts each check's rows.
 * One count over the whole table read every row in a single statement, which
 * can exceed the D1 time limit on a large organization (Work 73587a21).
 */
export async function countInPages(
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

export async function countLegacyRecurringPriorities(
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
export async function countLegacyBlueprintRevisions(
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
