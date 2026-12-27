/**
 * Read-only Postgres counts taken before the owner-approved legacy clean-up
 * writes run (Work efa065c0): settings and policy rows (5f4c9376), data
 * fixes (f77380ae, 01bc41ce), identity (07aeeb7a) and
 * memory rows (964409bb), and stored CMS bundles and docs builds (0c96c33e). Each check is one aggregate statement. Its plan is
 * read with EXPLAIN first and the statement runs only when the planner's
 * cost stays under a fixed bound. Returns counts only, never a stored value.
 */

import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { cmsDocsPreflightChecks } from "./legacy-cleanup-preflight/cms-docs";
import { columnFixPreflightChecks } from "./legacy-cleanup-preflight/column-fix";
import { graphRepairChecks } from "./legacy-cleanup-preflight/graph-repair";
import { identityPreflightChecks } from "./legacy-cleanup-preflight/identity";
import { leftoverTableChecks } from "./legacy-cleanup-preflight/leftover-tables";
import { memoryPreflightChecks } from "./legacy-cleanup-preflight/memory";
import { organizationStoreChecks } from "./legacy-cleanup-preflight/organization-store";
import { settingsPolicyPreflightChecks } from "./legacy-cleanup-preflight/settings-policy";
import type { PreflightCheck } from "./legacy-cleanup-preflight/types";
import { explainReportQuery } from "./report-explain";
import type { LegacyCleanupPreflightRow } from "./production-reports";

/** Planner cost above which a check is refused instead of run (about 1.5 GB of heap pages). */
export const PREFLIGHT_MAX_PLAN_COST = 200_000;
const ROWS_PER_CHECK = 40;

function planCost(plan: string[]): number | null {
	const match = /cost=[\d.]+\.\.([\d.]+)/.exec(plan[0] ?? "");
	return match ? Number(match[1]) : null;
}

function cell(value: unknown): string | number | boolean | null {
	if (typeof value === "bigint") return Number(value);
	if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
	if (
		typeof value === "number" ||
		typeof value === "boolean" ||
		typeof value === "string"
	)
		return value;
	return value == null ? null : String(value);
}

async function runChecks(
	db: DbQueryClient,
	checks: PreflightCheck[],
	deadline: number,
): Promise<{ rows: LegacyCleanupPreflightRow[]; complete: boolean }> {
	const rows: LegacyCleanupPreflightRow[] = [];
	for (const { check, staleFigure, table, maxRows, statement } of checks) {
		const base = {
			check,
			...(staleFigure === undefined ? {} : { staleFigure }),
		};
		if (Date.now() >= deadline) {
			rows.push({ ...base, error: "deadline" });
			continue;
		}
		try {
			if (table) {
				const [found] = (await db.all(
					sql`SELECT to_regclass(${table}::text) IS NOT NULL AS table_exists`,
				)) as Array<{ table_exists: boolean }>;
				if (!found?.table_exists) {
					rows.push({ ...base, exists: false });
					continue;
				}
			}
			const cost = planCost(await explainReportQuery(db, statement));
			if (cost === null || cost > PREFLIGHT_MAX_PLAN_COST) {
				rows.push({ ...base, planCost: cost, error: "plan_cost" });
				continue;
			}
			const result = (await db.all(
				sql`${statement} LIMIT ${maxRows ?? ROWS_PER_CHECK}`,
			)) as Array<Record<string, unknown>>;
			for (const row of result.length ? result : [{}])
				rows.push({
					...base,
					...Object.fromEntries(
						Object.entries(row).map(([key, value]) => [key, cell(value)]),
					),
					planCost: cost,
				});
		} catch (error) {
			console.warn("[production-report] preflight check failed", {
				check,
				error: String((error as { cause?: unknown })?.cause ?? error),
			});
			rows.push({ ...base, error: "read_failed" });
		}
	}
	return { rows, complete: rows.every((row) => !row.error) };
}

export function readSettingsPolicyPreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, settingsPolicyPreflightChecks(), input.deadline);
}

export function readColumnFixPreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, columnFixPreflightChecks(), input.deadline);
}

export function readIdentityPreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, identityPreflightChecks(), input.deadline);
}

export function readMemoryPreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, memoryPreflightChecks(), input.deadline);
}

export function readCmsDocsPreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, cmsDocsPreflightChecks(), input.deadline);
}

export function readOrganizationStoreCounts(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, organizationStoreChecks(), input.deadline);
}

export function readLeftoverTablePreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, leftoverTableChecks(), input.deadline);
}

/** Only identity columns. A link is scoped by both ends, as in the repair. */
export async function readUnrepairedMemoryKeys(db: DbQueryClient) {
	const rows = (await db.all(sql`SELECT o.id AS "organizationId",
 (SELECT json_agg(f.id)::text FROM memory_facts f WHERE f.organization_id=o.id) AS facts,
 (SELECT json_agg(d.id)::text FROM tedi_rationale_records d WHERE d.org_id=o.id) AS decisions,
 (SELECT json_agg(json_build_array(e.source_fact_id,e.target_fact_id,upper(e.relation_type)))::text
 FROM memory_edges e JOIN memory_facts a ON a.id=e.source_fact_id
 JOIN memory_facts b ON b.id=e.target_fact_id
 WHERE a.organization_id=o.id AND b.organization_id=o.id) AS links
 FROM organizations o JOIN memory_fact_org_counts c ON c.organization_id=o.id
 LEFT JOIN graph_projection_readiness g ON g.organization_id=o.id
 WHERE c.total>0 AND g.repair_phase IS NULL
 ORDER BY o.id LIMIT 15`)) as Array<{
		organizationId: string;
		facts: string | null;
		decisions: string | null;
		links: string | null;
	}>;
	return rows.map((row) => {
		if (!row.facts)
			throw new Error("Missing canonical facts for graph comparison");
		return {
			organizationId: row.organizationId,
			facts: JSON.parse(row.facts) as string[],
			decisions: JSON.parse(row.decisions ?? "[]") as string[],
			links: JSON.parse(row.links ?? "[]") as string[][],
		};
	});
}

export function readGraphRepairState(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, graphRepairChecks(), input.deadline);
}
