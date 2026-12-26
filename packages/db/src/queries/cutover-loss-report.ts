/**
 * Read-only accounting of the 6 November 2026 database move (Work f015950a):
 * the records the last top-up copy missed, a digest of that day's usage
 * charges to compare with the frozen copy, the runs left open, and the
 * schedules that ran before the move and no longer do. Returns ids, names of
 * schedules, counts and times; never a record's content.
 */

import { type SQL, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import type { LegacyCleanupPreflightRow } from "./production-reports";

const DAY = "2026-11-06";
const NEXT_DAY = "2026-11-07";
/** The switch, in the space-separated form the comparisons normalize to. */
const MOVE = "2026-11-06 14:16";
const TEDI_SINCE = "2026-10-01";
const SKILL_SINCE = "2026-09-01";
const DAY_MS = 86_400_000;

/** Stored timestamps are ISO or `YYYY-MM-DD HH:MM:SS`; compare one form. */
const at = (column: string) => sql.raw(`replace(${column}, 'T', ' ')`);
const onDay = (column: string) =>
	sql.raw(`${column} >= '${DAY}' AND ${column} < '${NEXT_DAY}'`);

function checks(): Array<{ check: string; statement: SQL }> {
	const costMissing =
		sql.raw(`EXISTS (SELECT 1 FROM billing_usage_reservations r
			WHERE r.id = c.reservation_id AND r.status = 'settled')
		AND NOT EXISTS (SELECT 1 FROM tedi_call_costs k
			WHERE k.billing_reservation_id = c.reservation_id)`);
	return [
		{
			check: "charges",
			statement: sql`SELECT c.organization_id AS "organizationId", o.slug AS organization,
					count(*)::int AS charges,
					(count(*) FILTER (WHERE ${costMissing}))::int AS "withoutCostRow",
					min(c.created_at) FILTER (WHERE ${costMissing}) AS "firstWithoutCostRow",
					max(c.created_at) FILTER (WHERE ${costMissing}) AS "lastWithoutCostRow",
					sum(c.provider_cost_micros)::text AS "providerCostMicros",
					sum(c.customer_charge_micros)::text AS "customerChargeMicros",
					md5(string_agg(concat_ws('|', c.id, c.organization_id,
						coalesce(c.reservation_id, ''), c.input_tokens, c.output_tokens,
						c.included_tokens_applied, c.metered_overage_tokens,
						c.provider_cost_micros, c.customer_charge_micros,
						c.credit_applied_micros, c.created_at), ',' ORDER BY c.id COLLATE "C")) AS digest
				FROM billing_usage_charges c
				LEFT JOIN organizations o ON o.id = c.organization_id
				WHERE ${onDay("c.created_at")}
				GROUP BY c.organization_id, o.slug ORDER BY c.organization_id`,
		},
		...["2026-11-05", DAY].map((day) => {
			const next = day === DAY ? NEXT_DAY : DAY;
			const window = (column: string) =>
				sql.raw(`${column} >= '${day}' AND ${column} < '${next}'`);
			return {
				check: `runs_without_record ${day}`,
				statement: sql`WITH named AS (
						SELECT org_id AS org, run_id AS run, created_at AS seen, true AS certain
							FROM trace_bundles WHERE ${window("created_at")}
						UNION ALL SELECT org_id, run_id, created_at, true
							FROM tedi_rationale_records WHERE ${window("created_at")}
						UNION ALL SELECT organization_id, origin_tedi_run_id, started_at, true
							FROM skill_runs WHERE ${window("started_at")}
						UNION ALL SELECT organization_id, run_id, created_at, false
							FROM billing_usage_reservations WHERE ${window("created_at")}
					), missing AS (
						SELECT org, run, bool_or(certain) AS certain,
							min(seen) AS first, max(seen) AS last
						FROM named n WHERE run IS NOT NULL AND NOT EXISTS (
							SELECT 1 FROM runtime_submissions s
							WHERE s.organization_id = n.org AND (s.run_id = n.run OR s.id = n.run))
						GROUP BY org, run
					)
					SELECT m.org AS "organizationId", o.slug AS organization,
						(count(*) FILTER (WHERE certain))::int AS certain,
						count(*)::int AS "upTo",
						min(first) AS first, max(last) AS last
					FROM missing m LEFT JOIN organizations o ON o.id = m.org
					GROUP BY m.org, o.slug ORDER BY m.org`,
			};
		}),
		{
			check: "comments_without_history_line",
			statement: sql`SELECT c.org_id AS "organizationId", o.slug AS organization,
					count(*)::int AS rows, min(c.created_at) AS first, max(c.created_at) AS last
				FROM work_item_comments c LEFT JOIN organizations o ON o.id = c.org_id
				WHERE ${onDay("c.created_at")}
					AND NOT EXISTS (SELECT 1 FROM work_events e WHERE e.id = c.id)
				GROUP BY c.org_id, o.slug ORDER BY c.org_id`,
		},
		{
			check: "attempts_without_history_line",
			statement: sql`SELECT a.org_id AS "organizationId", o.slug AS organization,
					count(*)::int AS rows, min(a.started_at) AS first, max(a.started_at) AS last
				FROM work_attempts a LEFT JOIN organizations o ON o.id = a.org_id
				WHERE ${onDay("a.started_at")}
					AND NOT EXISTS (SELECT 1 FROM work_events e
						WHERE e.org_id = a.org_id AND e.attempt_id = a.id)
				GROUP BY a.org_id, o.slug ORDER BY a.org_id`,
		},
		{
			check: "history_gap",
			statement: sql`SELECT e.org_id AS "organizationId", o.slug AS organization,
					max(e.occurred_at) FILTER (WHERE ${at("e.occurred_at")} < ${`${DAY} 12:05`}) AS "lastBefore",
					min(e.occurred_at) FILTER (WHERE ${at("e.occurred_at")} >= ${`${DAY} 12:05`}) AS "firstAfter",
					(count(*) FILTER (WHERE ${at("e.occurred_at")} >= ${`${DAY} 12:05`}
						AND ${at("e.occurred_at")} < ${`${DAY} 14:35`}))::int AS "rowsInGap"
				FROM work_events e LEFT JOIN organizations o ON o.id = e.org_id
				WHERE ${onDay("e.occurred_at")}
				GROUP BY e.org_id, o.slug ORDER BY e.org_id`,
		},
		{
			check: "open_runs",
			statement: sql`SELECT s.organization_id AS "organizationId", o.slug AS organization,
					s.id, s.status, s.source_kind AS "sourceKind", s.subject_kind AS "subjectKind",
					s.runtime_backend AS backend, s.tedi_id AS "tediId",
					s.created_at AS "createdAt", s.updated_at AS "updatedAt",
					(SELECT a.status FROM runtime_submission_attempts a
						WHERE a.id = s.current_attempt_id) AS "attemptStatus"
				FROM runtime_submissions s LEFT JOIN organizations o ON o.id = s.organization_id
				WHERE s.status NOT IN ('settled', 'failed', 'canceled')
					AND s.created_at < ${NEXT_DAY}
				ORDER BY s.created_at`,
		},
		{
			check: "skill_schedule",
			statement: sql`SELECT s.organization_id AS "organizationId", o.slug AS organization,
					e.slug AS skill, s.id AS "scheduleId", t.slug AS tedi, s.cron, s.enabled,
					t.status AS "tediStatus", t.retired_at AS "tediRetiredAt",
					s.last_fire_at AS "lastFireAt", s.next_fire_at AS "nextFireAt",
					left(s.last_error, 160) AS "lastError",
					s.last_budget_blocked_reason AS "budgetBlocked",
					(SELECT count(*) FROM skill_runs r WHERE r.skill_id = s.skill_id
						AND r.started_at >= ${SKILL_SINCE} AND ${at("r.started_at")} < ${MOVE})::int AS "runsBefore",
					(SELECT count(*) FROM skill_runs r WHERE r.skill_id = s.skill_id
						AND ${at("r.started_at")} >= ${MOVE})::int AS "runsAfter",
					(SELECT max(r.started_at) FROM skill_runs r WHERE r.skill_id = s.skill_id) AS "lastRunAt"
				FROM skill_schedules s
				LEFT JOIN organizations o ON o.id = s.organization_id
				LEFT JOIN skill_entries e ON e.id = s.skill_id
				LEFT JOIN tedis t ON t.id = s.tedi_id
				WHERE ${at("s.created_at")} < ${MOVE}
				ORDER BY s.organization_id, s.id`,
		},
		{
			check: "tedi_schedule",
			statement: sql`SELECT f.*, o.slug AS organization, t.slug AS tedi,
					t.status AS "tediStatus", t.retired_at AS "tediRetiredAt"
				FROM (SELECT org_id AS "organizationId", tedi_id AS "tediId", cron_name AS cron,
						(count(*) FILTER (WHERE ${at("started_at")} < ${MOVE}))::int AS "runsBefore",
						(count(*) FILTER (WHERE ${at("started_at")} >= ${MOVE}))::int AS "runsAfter",
						min(started_at) FILTER (WHERE ${at("started_at")} < ${MOVE}) AS "firstBefore",
						max(started_at) FILTER (WHERE ${at("started_at")} < ${MOVE}) AS "lastBefore",
						max(started_at) AS "lastRunAt"
					FROM tedi_cron_executions WHERE started_at >= ${TEDI_SINCE}
					GROUP BY org_id, tedi_id, cron_name) f
				LEFT JOIN organizations o ON o.id = f."organizationId"
				LEFT JOIN tedis t ON t.id = f."tediId"
				WHERE f."runsBefore" > 0
				ORDER BY f."organizationId", f."tediId", f.cron`,
		},
	];
}

const time = (value: unknown) =>
	typeof value === "string"
		? Date.parse(`${value.replace(" ", "T").replace(/Z$/, "")}Z`)
		: Number.NaN;

/** Usual time between a schedule's runs before the move, if it repeated. */
function usualGap(row: Record<string, unknown>): number | null {
	const runs = Number(row.runsBefore);
	const gap = (time(row.lastBefore) - time(row.firstBefore)) / (runs - 1);
	return runs > 1 && Number.isFinite(gap) ? gap : null;
}

/** Why a schedule that existed before the move counts as stopped, or null. */
function stoppedReason(
	check: string,
	row: Record<string, unknown>,
	now: number,
): string | null {
	if (check === "tedi_schedule") {
		const gap = usualGap(row);
		// A single earlier run says nothing about when the next was due.
		if (gap === null) return null;
		if (Number(row.runsAfter) === 0) return "no run since the move";
		return now - time(row.lastRunAt) > Math.max(3 * gap, 2 * DAY_MS)
			? "stopped after the move"
			: null;
	}
	const ranBefore =
		Number(row.runsBefore) > 0 || time(row.lastFireAt) < time(MOVE);
	const overdue = row.enabled === true && now - time(row.nextFireAt) > DAY_MS;
	if (overdue) return "overdue";
	if (!ranBefore) return null;
	if (Number(row.runsAfter) === 0) return "no run since the move";
	return row.enabled === true ? null : "disabled since";
}

function cell(value: unknown): string | number | boolean | null {
	if (typeof value === "bigint") return Number(value);
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (value == null) return null;
	const text = value instanceof Date ? value.toISOString() : String(value);
	return text.slice(0, 500);
}

/**
 * Every finding, one row each, followed by a `schedule_totals` row per kind so
 * an empty list is told apart from a list that was never read.
 */
export async function readCutoverLossReport(
	db: DbQueryClient,
	input: { deadline: number; now: Date },
): Promise<LegacyCleanupPreflightRow[]> {
	const rows: LegacyCleanupPreflightRow[] = [];
	for (const { check, statement } of checks()) {
		if (Date.now() >= input.deadline)
			throw new Error("Cutover loss report timed out");
		const result = (await db.all(statement)) as Array<Record<string, unknown>>;
		const schedule = check.endsWith("_schedule");
		let listed = 0;
		for (const row of result) {
			const reason = schedule
				? stoppedReason(check, row, input.now.getTime())
				: undefined;
			if (reason === null) continue;
			listed++;
			rows.push({
				...Object.fromEntries(
					Object.entries(row).map(([key, value]) => [key, cell(value)]),
				),
				check,
				...(reason ? { stopped: reason } : {}),
			});
		}
		if (schedule)
			rows.push({
				check: "schedule_totals",
				kind: check,
				read: result.length,
				stopped: listed,
				ranOnceBefore: result.filter(
					(row) => check === "tedi_schedule" && usualGap(row) === null,
				).length,
			});
		else if (!result.length) rows.push({ check, rows: 0 });
	}
	return rows;
}
