import { eq, sql, type SQL } from "drizzle-orm";
import { d1RetentionPolicies as corePolicies } from "../schema-pg/core";
import { anyIds, coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { auditEvents } from "../schema/audit-events";
import {
	D1_RETENTION_MODES,
	d1RetentionPolicies as archivePolicies,
	type D1RetentionPolicyRow,
} from "../schema/d1-retention";
import { MCP_TELEMETRY_ACTIONS } from "../utils/audit-telemetry";
import {
	type D1RetentionTableSpec,
	getD1RetentionTableSpec,
} from "./d1-retention-tables";

export const MCP_TELEMETRY_KEEP_DAYS = 14;

export type D1RetentionCutoff = number | string;

export type D1RetentionPolicyCutoff =
	| D1RetentionCutoff
	| {
			standard: number;
			telemetry: number;
	  };

/** Audit telemetry may move earlier; all other actions retain the policy window. */
export function d1RetentionPolicyCutoff(
	tableSpec: D1RetentionTableSpec,
	now: Date,
	policy: Pick<D1RetentionPolicyRow, "keepDays">,
): D1RetentionPolicyCutoff {
	const standard = d1RetentionCutoff(
		tableSpec,
		now,
		d1RetentionEffectiveKeepDays(tableSpec, policy),
	);
	return tableSpec.tableName === "audit_events"
		? {
				standard: Number(standard),
				telemetry: Number(
					d1RetentionCutoff(tableSpec, now, MCP_TELEMETRY_KEEP_DAYS),
				),
			}
		: standard;
}

export function auditRetentionRanges(
	db: DbQueryClient,
	cutoff: {
		standard: number;
		telemetry: number;
	},
): [SQL, SQL] {
	return [
		sql`${auditEvents.timestamp} < ${retentionTimestamp(db, Math.min(cutoff.standard, cutoff.telemetry))}`,
		sql`${anyIds(db, auditEvents.action, [...MCP_TELEMETRY_ACTIONS])}
			AND ${auditEvents.timestamp} < ${retentionTimestamp(db, cutoff.telemetry)}`,
	];
}

export function retentionExpiredPredicate(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	cutoff: D1RetentionPolicyCutoff,
): SQL {
	if (typeof cutoff !== "object")
		return sql`${tableSpec.timestamp} < ${tableSpec.format === "epoch_seconds" ? retentionTimestamp(db, Number(cutoff)) : sql`${cutoff}`}`;
	return sql`(${sql.join(auditRetentionRanges(db, cutoff), sql` OR `)})`;
}

export function retentionTimestamp(db: DbQueryClient, seconds: number): SQL {
	return coreStore(db) === "postgres"
		? sql`to_timestamp(${seconds})`
		: sql`${seconds}`;
}

/** The exclusive cutoff value in the table's own timestamp representation. */
export function d1RetentionCutoff(
	tableSpec: D1RetentionTableSpec,
	now: Date,
	keepDays: number,
): D1RetentionCutoff {
	const cutoffMs = now.getTime() - keepDays * 86_400_000;
	if (tableSpec.format === "epoch_seconds") return Math.floor(cutoffMs / 1000);
	return new Date(cutoffMs).toISOString().slice(0, 10);
}

export function isD1RetentionExpired(
	tableSpec: D1RetentionTableSpec,
	value: unknown,
	cutoff: D1RetentionPolicyCutoff,
	action?: unknown,
): boolean {
	if (typeof cutoff === "object") {
		return isD1RetentionExpired(
			tableSpec,
			value,
			typeof action === "string" && MCP_TELEMETRY_ACTIONS.has(action)
				? cutoff.telemetry
				: cutoff.standard,
		);
	}
	if (value === null || value === undefined) return false;
	if (tableSpec.format === "epoch_seconds") {
		return (
			typeof value === "number" &&
			Number.isFinite(new Date(value * 1000).getTime()) &&
			value < (cutoff as number)
		);
	}
	if (
		typeof value !== "string" ||
		!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?$/.test(value)
	)
		return false;
	const parsed = new Date(
		value.length === 10
			? `${value}T00:00:00Z`
			: `${value.replace(" ", "T").replace(/Z$/, "")}Z`,
	);
	return (
		Number.isFinite(parsed.getTime()) &&
		parsed.toISOString().slice(0, 10) === value.slice(0, 10) &&
		value < (cutoff as string)
	);
}

/**
 * The keep window a run uses: the row's `keep_days`, raised to the table's
 * floor. A row below the floor (the shipped audit seed says 14 days against
 * a 90-day floor) runs with the floor and reports both values, instead of
 * being refused on every tick and never even dry-running.
 */
export function d1RetentionEffectiveKeepDays(
	tableSpec: Pick<D1RetentionTableSpec, "minKeepDays">,
	policy: Pick<D1RetentionPolicyRow, "keepDays">,
): number {
	return Math.max(policy.keepDays, tableSpec.minKeepDays);
}

/** Why a policy row cannot run; null when it can. */
export function d1RetentionPolicyProblem(
	policy: Pick<D1RetentionPolicyRow, "tableName" | "mode" | "keepDays">,
): string | null {
	const tableSpec = getD1RetentionTableSpec(policy.tableName);
	if (!tableSpec) return "unsupported_table";
	if (!D1_RETENTION_MODES.includes(policy.mode)) return "unsupported_mode";
	if (!Number.isInteger(policy.keepDays)) return "keep_days_not_integer";
	if (
		policy.tableName === "tedi_call_costs" &&
		policy.mode === "move_to_logs_db"
	)
		return "call_cost_source_retirement_disabled";
	if (
		policy.mode === "copy_to_logs_db" &&
		policy.tableName !== "tedi_call_costs"
	)
		return "logs_db_unsupported";
	if (policy.mode === "move_to_logs_db" && !tableSpec.logsDb) {
		return "logs_db_unsupported";
	}
	return null;
}

export async function listActiveD1RetentionPolicies(
	db: DbQueryClient,
): Promise<D1RetentionPolicyRow[]> {
	const d1RetentionPolicies =
		coreStore(db) === "postgres" ? corePolicies : archivePolicies;
	const rows = await db
		.select()
		.from(d1RetentionPolicies)
		.orderBy(d1RetentionPolicies.tableName);
	return rows.filter((row) => row.mode !== "off");
}

export async function readCallCostRetentionPolicy(db: DbQueryClient) {
	const [policy] = await db
		.select()
		.from(corePolicies)
		.where(eq(corePolicies.tableName, "tedi_call_costs"))
		.limit(1);
	return policy ?? null;
}
