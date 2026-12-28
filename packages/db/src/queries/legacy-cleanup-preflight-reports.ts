/**
 * Read-only Postgres counts taken before an owner-approved legacy clean-up:
 * the stored sign-in subject of memberships (d55e2d5e), stored CMS bundles and docs
 * builds (0c96c33e) and leftover tables (6f22e035). Each check is one aggregate
 * statement. Its plan is read with EXPLAIN first and the statement runs only
 * when the planner's cost stays under a fixed bound. Returns counts only, never
 * a stored value.
 */

import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { cmsDocsPreflightChecks } from "./legacy-cleanup-preflight/cms-docs";
import { identityPreflightChecks } from "./legacy-cleanup-preflight/identity";
import { leftoverTableChecks } from "./legacy-cleanup-preflight/leftover-tables";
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

export function readIdentityPreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, identityPreflightChecks(), input.deadline);
}

export function readCmsDocsPreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, cmsDocsPreflightChecks(), input.deadline);
}

export function readLeftoverTablePreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, leftoverTableChecks(), input.deadline);
}
