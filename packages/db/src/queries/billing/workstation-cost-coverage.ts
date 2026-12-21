/** Workstation cost coverage over recorded provider usage. */

import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { billingProviderUsage as schemaBillingProviderUsage } from "../../schema/billing-usage";
import { jgetNumber, jgetText } from "./json-paths";
import {
	allocationTimestamp,
	EVIDENCE_TRIM_CHARS,
	instant,
	instrText,
	jinteger,
	jsonDocument,
	jtype,
	postgres,
	trimChars,
} from "./workstation-cost-coverage-sql";

export interface WorkstationCostCoverageResult {
	periodStart: string;
	periodEnd: string;
	observedAt: string;
	unit: "compute_seconds";
	basis: "recorded_lease_end_wall_clock";
	status: "none" | "partial" | "recorded_rows_reconciled";
	knownAttributedCostMicros: number | null;
	total: { rowCount: number; leaseSeconds: number };
	reconciled: { rowCount: number; leaseSeconds: number };
	pending: { rowCount: number; leaseSeconds: number };
	unproven: { rowCount: number; leaseSeconds: number };
}

/** One scoped aggregate: no allocation, price reconstruction or financial writes.
 * Lease-end timestamps select the window; seconds are a wall-clock proxy.
 * Evidence establishes stored allocation consistency, not invoice verification.
 */
export async function getWorkstationCostCoverage(
	db: DbClient,
	input: {
		organizationId: string;
		periodStart: string;
		periodEnd: string;
	},
): Promise<WorkstationCostCoverageResult> {
	const start = Date.parse(input.periodStart),
		end = Date.parse(input.periodEnd);
	if (
		!input.organizationId.trim() ||
		!Number.isFinite(start) ||
		!Number.isFinite(end) ||
		start >= end
	)
		throw new Error("Invalid workstation coverage window or organization");
	const periodStart = new Date(start).toISOString(),
		periodEnd = new Date(end).toISOString();
	const pg = postgres(db);
	const usage = coreTable(db, schemaBillingProviderUsage);
	const scoped = db.$with("scoped").as(
		db
			.select({
				quantity: usage.quantity,
				cost: sql<number>`${usage.providerCostMicros}`.as("cost"),
				quality: sql<string>`${usage.providerCostQuality}`.as("quality"),
				occurred: sql<string>`${usage.occurredAt}`.as("occurred"),
				evidence: jsonDocument(db, usage.metadata).as("evidence"),
			})
			.from(usage)
			.where(
				and(
					eq(usage.organizationId, input.organizationId),
					gte(usage.occurredAt, periodStart),
					lt(usage.occurredAt, periodEnd),
					sql`${usage.usageKind} = 'workstation_compute' AND ${usage.provider} = 'cloudflare' AND ${usage.unit} = 'compute_seconds'`,
				),
			),
	);
	const fields = db.$with("fields").as(
		db
			.select({
				quantity: scoped.quantity,
				cost: scoped.cost,
				quality: scoped.quality,
				occurred: scoped.occurred,
				evidence: scoped.evidence,
				chargePeriod: jgetText(db, scoped.evidence, [
					"allocation",
					"chargePeriod",
				]).as("charge_period"),
				chargeTotal: jgetNumber(db, scoped.evidence, [
					"allocation",
					"chargeTotalMicros",
				]).as("charge_total"),
				share: jgetNumber(db, scoped.evidence, [
					"allocation",
					"shareBasisPoints",
				]).as("share"),
				numericOk: sql<number>`CASE WHEN ${
					pg
						? sql`pg_typeof(${scoped.quantity}) IN ('smallint','integer','bigint')`
						: sql`typeof(${scoped.quantity}) = 'integer'`
				} AND ${scoped.quantity} BETWEEN 0 AND 9007199254740991
 AND ${
		pg
			? sql`pg_typeof(${scoped.cost}) IN ('smallint','integer','bigint')`
			: sql`typeof(${scoped.cost}) = 'integer'`
 } AND ${scoped.cost} BETWEEN 0 AND 9007199254740991 THEN 1 ELSE 0 END`.as(
					"numeric_ok",
				),
			})
			.from(scoped),
	);
	const periods = db.$with("periods").as(
		db
			.select({
				quantity: fields.quantity,
				cost: fields.cost,
				quality: fields.quality,
				occurred: fields.occurred,
				evidence: fields.evidence,
				chargePeriod: fields.chargePeriod,
				chargeTotal: fields.chargeTotal,
				share: fields.share,
				numericOk: fields.numericOk,
				allocationStart: (pg
					? sql`substr(${fields.chargePeriod}, 1, GREATEST(${instrText(db, fields.chargePeriod, "..")} - 1, 0))`
					: sql`substr(${fields.chargePeriod}, 1, ${instrText(db, fields.chargePeriod, "..")} - 1)`
				).as("allocation_start"),
				allocationEnd:
					sql<string>`substr(${fields.chargePeriod}, ${instrText(db, fields.chargePeriod, "..")} + 2)`.as(
						"allocation_end",
					),
			})
			.from(fields),
	);
	const p = periods;
	const classified = db.$with("classified").as(
		db
			.select({
				quantity: p.quantity,
				cost: p.cost,
				numericOk: p.numericOk,
				category: sql<string>`CASE WHEN ${p.quality} = 'provider_reconciled'
 AND ${jtype(db, p.evidence, ["pricingStatus"])} = 'string' AND ${jgetText(db, p.evidence, ["pricingStatus"])} = 'allocated'
 AND ${jtype(db, p.evidence, ["allocation"])} = 'object'
 AND ${jgetText(db, p.evidence, ["allocation", "basis"])} = 'workstation_lease_wall_clock_share'
 AND ${jtype(db, p.evidence, ["allocation", "chargeSourceRef"])} = 'string' AND length(${trimChars(db, jgetText(db, p.evidence, ["allocation", "chargeSourceRef"]), EVIDENCE_TRIM_CHARS)}) > 0
 AND ${jtype(db, p.evidence, ["allocation", "chargePeriod"])} = 'string' AND ${instrText(db, p.chargePeriod, "..")} > 0 AND ${instrText(db, p.allocationEnd, "..")} = 0
 AND ${allocationTimestamp(db, "allocation_start")} AND ${allocationTimestamp(db, "allocation_end")}
 AND ${instant(db, p.allocationStart)} < ${instant(db, p.allocationEnd)}
 AND ${instant(db, p.occurred)} >= ${instant(db, p.allocationStart)} AND ${instant(db, p.occurred)} < ${instant(db, p.allocationEnd)}
 AND ${jinteger(db, p.evidence, ["allocation", "chargeTotalMicros"])} AND ${p.chargeTotal} BETWEEN 0 AND 9007199254740991 AND ${p.cost} <= ${p.chargeTotal}
 AND ${jinteger(db, p.evidence, ["allocation", "shareBasisPoints"])} AND ${p.share} BETWEEN 0 AND 10000
 THEN 'reconciled' WHEN ${p.quality} = 'estimated' THEN 'pending' ELSE 'unproven' END`.as(
					"category",
				),
			})
			.from(p),
	);
	const c = classified;
	// Group once by category instead of one SUM(CASE category ...) per output:
	// SQLite inlines the CTEs, so every reference to the category re-ran the
	// whole JSON classification for each row (about 290 ms a call in
	// production on 21 Nov 2026, enough to tip main D1 into overload).
	const groups = await db
		.with(scoped, fields, periods, classified)
		.select({
			category: c.category,
			numericOk: c.numericOk,
			rows: sql<number>`COUNT(*)`,
			// Postgres SUM(bigint) is numeric and drivers return it as text;
			// float8 keeps the totals numeric for the safe-integer checks below.
			seconds: sql<number>`COALESCE(SUM(${c.quantity})${pg ? sql`::float8` : sql``}, 0)`,
			cost: sql<number>`COALESCE(SUM(${c.cost})${pg ? sql`::float8` : sql``}, 0)`,
		})
		.from(c)
		.groupBy(c.category, c.numericOk);
	const totals: Record<string, number> = {
		total_rows: 0,
		total_seconds: 0,
		invalid_rows: 0,
		reconciled_rows: 0,
		reconciled_seconds: 0,
		reconciled_cost: 0,
		pending_rows: 0,
		pending_seconds: 0,
		unproven_rows: 0,
		unproven_seconds: 0,
	};
	const add = (key: string, value: unknown) => {
		totals[key] = (totals[key] ?? 0) + (value as number);
	};
	for (const group of groups) {
		const { category, numericOk, rows, seconds, cost } = group as Record<
			string,
			unknown
		>;
		if (
			typeof rows !== "number" ||
			!Number.isSafeInteger(rows) ||
			rows < 0 ||
			!["reconciled", "pending", "unproven"].includes(category as string)
		)
			throw new Error("Unsafe workstation usage numeric evidence");
		add("total_rows", rows);
		add(`${category}_rows`, rows);
		if (numericOk !== 1) {
			add("invalid_rows", rows);
			continue;
		}
		add("total_seconds", seconds);
		add(`${category}_seconds`, seconds);
		if (category === "reconciled") add("reconciled_cost", cost);
	}
	const row = totals as Record<string, unknown>;
	if (
		Object.values(row).some(
			(value) =>
				typeof value !== "number" || !Number.isSafeInteger(value) || value < 0,
		) ||
		row.invalid_rows !== 0
	)
		throw new Error("Unsafe workstation usage numeric evidence");
	const n = (key: string) => row[key] as number;
	const group = (prefix: string) => ({
		rowCount: n(`${prefix}_rows`),
		leaseSeconds: n(`${prefix}_seconds`),
	});
	return {
		periodStart,
		periodEnd,
		observedAt: new Date().toISOString(),
		unit: "compute_seconds",
		basis: "recorded_lease_end_wall_clock",
		status:
			n("total_rows") === 0
				? "none"
				: n("total_rows") === n("reconciled_rows")
					? "recorded_rows_reconciled"
					: "partial",
		knownAttributedCostMicros:
			n("reconciled_rows") === 0 ? null : n("reconciled_cost"),
		total: group("total"),
		reconciled: group("reconciled"),
		pending: group("pending"),
		unproven: group("unproven"),
	};
}
