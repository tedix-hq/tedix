/** Dynamic Worker charge allocation across anonymous load rows. */

import {
	DYNAMIC_WORKER_PROVIDER,
	DYNAMIC_WORKER_COST_USD_MICROS,
} from "@tedix/api-contract/utils/credit-pricing";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, gte, lt, sql, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import {
	type BillingProviderUsage,
	billingProviderUsage as schemaBillingProviderUsage,
} from "../../schema/billing-usage";
import { jgetText } from "./json-paths";

/**
 * Allocate in one statement: tens of thousands of daily loads must not require
 * one D1 subrequest per row. A row carries `quantity` loads (one row per run
 * and identity), so shares are per load unit, not per row. The windowed share
 * key keeps the count and ordered remainder split on the same snapshot,
 * including during late arrivals.
 */
export async function applyDynamicWorkerCostAllocation(
	db: DbClient,
	input: {
		periodStart: string;
		periodEnd: string;
		totalCostMicros: number;
		billedQuantity: number | null;
		evidenceRef: string;
	},
) {
	if (!Number.isSafeInteger(input.totalCostMicros) || input.totalCostMicros < 0)
		throw new Error("Invalid Dynamic Worker charge");
	const billed =
		input.billedQuantity !== null &&
		Number.isSafeInteger(input.billedQuantity) &&
		input.billedQuantity > 0
			? input.billedQuantity
			: null;
	if (billed !== null && !Number.isSafeInteger(input.totalCostMicros * billed))
		throw new Error(
			"Dynamic Worker allocation exceeds safe monetary precision",
		);

	// A bound JS number can arrive as REAL, which would turn the integer share
	// split into fractions; cast the validated safe integers back.
	const billedSql = sql`CAST(${billed} AS INTEGER)`;
	const totalSql = sql`CAST(${input.totalCostMicros} AS INTEGER)`;
	const unitSql = sql`CAST(${DYNAMIC_WORKER_COST_USD_MICROS} AS INTEGER)`;
	const pg = coreStore(db) === "postgres";
	const usage = coreTable(db, schemaBillingProviderUsage);
	const targets = db.$with("worker_targets").as(
		db
			.select({
				id: usage.id,
				metadata: usage.metadata,
				quantity: usage.quantity,
				// Units through this row in id order; the row owns load units
				// (cumulative - quantity, cumulative].
				cumulative:
					sql<number>`SUM(${usage.quantity}) OVER (ORDER BY ${usage.id} ROWS UNBOUNDED PRECEDING)`.as(
						"cumulative",
					),
				n: sql<number>`SUM(${usage.quantity}) OVER ()`.as("n"),
			})
			.from(usage)
			.where(
				and(
					eq(usage.provider, DYNAMIC_WORKER_PROVIDER),
					sql`${usage.organizationId} IS NOT NULL`,
					sql`${usage.quantity} > 0`,
					sql`${jgetText(db, usage.metadata, ["identity"])} = 'anonymous'`,
					gte(usage.occurredAt, input.periodStart),
					lt(usage.occurredAt, input.periodEnd),
				),
			),
	);
	// SQLite `/` is float division and `%` is fmod; Postgres integer `/` and `%`
	// truncate, so the share math is spelled out in float8 there. LEAST/GREATEST
	// replace SQLite's two-argument MIN/MAX.
	const least = (a: SQLWrapper, b: SQLWrapper) =>
		pg ? sql`LEAST(${a}, ${b})` : sql`MIN(${a}, ${b})`;
	const greatest = (a: SQLWrapper, b: SQLWrapper) =>
		pg ? sql`GREATEST(${a}, ${b})` : sql`MAX(${a}, ${b})`;
	const shareDiv = (numerator: SQLWrapper, denominator: SQLWrapper) =>
		pg
			? sql`(${numerator})::float8 / ${denominator}`
			: sql`${numerator} / ${denominator}`;
	const modulo = (value: SQLWrapper, divisor: SQLWrapper) =>
		pg
			? sql`(${value} - trunc((${value}) / (${divisor})) * (${divisor}))`
			: sql`${value} % ${divisor}`;
	const totals = db.$with("worker_totals").as(
		db
			.select({
				id: targets.id,
				metadata: targets.metadata,
				quantity: targets.quantity,
				cumulative: targets.cumulative,
				n: targets.n,
				allocated:
					sql<number>`CASE WHEN ${billedSql} IS NULL THEN 0 ELSE ${shareDiv(sql`${totalSql} * ${least(targets.n, billedSql)}`, billedSql)} END`.as(
						"allocated",
					),
			})
			.from(targets),
	);
	const updates = db.$with("worker_updates").as(
		db
			.select({
				id: totals.id,
				// Each load unit gets allocated / n; the first allocated % n units
				// in id order get one extra micro.
				cost: sql<number>`CASE WHEN ${billedSql} IS NULL THEN ${unitSql} * ${totals.quantity}
   ELSE ${totals.quantity} * (${shareDiv(totals.allocated, totals.n)})
    + ${greatest(sql`0`, sql`${least(totals.cumulative, modulo(totals.allocated, totals.n))} - (${totals.cumulative} - ${totals.quantity})`)} END${pg ? sql`::bigint` : sql``}`.as(
					"cost",
				),
				quality: sql<
					BillingProviderUsage["providerCostQuality"]
				>`CASE WHEN ${billedSql} IS NULL THEN 'estimated' ELSE 'provider_reconciled' END`.as(
					"quality",
				),
				evidence: pg
					? sql<
							Record<string, JsonValue>
						>`jsonb_set(jsonb_set(${totals.metadata}, '{pricingStatus}', to_jsonb(CASE WHEN ${billedSql} IS NULL THEN 'pending' ELSE 'allocated' END)), '{allocation}', jsonb_build_object(
   'basis', 'anonymous_worker_load_share', 'chargePeriod', CAST(${`${input.periodStart}..${input.periodEnd}`} AS text),
   'chargeSourceRef', CAST(${input.evidenceRef} AS text), 'chargeTotalMicros', ${totalSql},
   'billedQuantity', ${billedSql}, 'recordedQuantity', ${totals.n}
  ))`.as("evidence")
					: sql<
							Record<string, JsonValue>
						>`json_set(${totals.metadata}, '$.pricingStatus', CASE WHEN ${billedSql} IS NULL THEN 'pending' ELSE 'allocated' END, '$.allocation', json_object(
   'basis', 'anonymous_worker_load_share', 'chargePeriod', ${`${input.periodStart}..${input.periodEnd}`},
   'chargeSourceRef', ${input.evidenceRef}, 'chargeTotalMicros', ${totalSql},
   'billedQuantity', ${billedSql}, 'recordedQuantity', ${totals.n}
  ))`.as("evidence"),
			})
			.from(totals),
	);
	await db
		.with(targets, totals, updates)
		.update(usage)
		.set({
			providerCostMicros: sql`${updates.cost}`,
			providerCostQuality: sql`${updates.quality}`,
			metadata: sql`${updates.evidence}`,
		})
		.from(updates)
		.where(
			and(
				eq(usage.id, updates.id),
				sql`(${usage.providerCostMicros} != ${updates.cost} OR ${usage.providerCostQuality} != ${updates.quality} OR ${usage.metadata} != ${updates.evidence})`,
			),
		);
}

/** Provider totals must come from allocated rows, never customer estimates. */
export async function sumDynamicWorkerAllocatedCost(
	db: DbClient,
	input: { periodStart: string; periodEnd: string },
) {
	const usage = coreTable(db, schemaBillingProviderUsage);
	const [row] = await db
		.select({
			micros: sql<number>`COALESCE(SUM(${usage.providerCostMicros}), 0)`,
			rows: sql<number>`COUNT(*)`,
		})
		.from(usage)
		.where(
			and(
				eq(usage.provider, DYNAMIC_WORKER_PROVIDER),
				eq(usage.providerCostQuality, "provider_reconciled"),
				sql`${usage.organizationId} IS NOT NULL`,
				gte(usage.occurredAt, input.periodStart),
				lt(usage.occurredAt, input.periodEnd),
				sql`${jgetText(db, usage.metadata, ["allocation", "chargePeriod"])} = ${`${input.periodStart}..${input.periodEnd}`}`,
			),
		);
	return { micros: Number(row?.micros ?? 0), rows: Number(row?.rows ?? 0) };
}
