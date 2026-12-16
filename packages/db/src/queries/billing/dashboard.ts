import { and, desc, eq, gte, gt, lt, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	billingCreditConsumptions as schemaConsumptions,
	billingCreditTopUps as schemaTopUps,
} from "../../schema/billing-credits";

export async function listDailyCreditUsage(
	db: DbQueryClient,
	input: {
		organizationId: string;
		from: string;
		to: string;
		periodStart?: string;
	},
) {
	const consumption = coreTable(db, schemaConsumptions);
	const day = sql<string>`substr(${consumption.createdAt}, 1, 10)`;
	return db
		.select({
			day: day.as("usage_day"),
			kind: consumption.kind,
			credits: sql<number>`sum(${consumption.credits})`
				.mapWith((value) => {
					const credits = Number(value);
					if (!Number.isSafeInteger(credits))
						throw new Error(
							"Daily credit usage exceeds safe monetary precision",
						);
					return credits;
				})
				.as("credits_used"),
		})
		.from(consumption)
		.where(
			and(
				eq(consumption.organizationId, input.organizationId),
				input.periodStart
					? eq(consumption.periodStart, input.periodStart)
					: and(
							gt(consumption.periodEnd, input.from),
							lt(consumption.periodStart, input.to),
						),
				gte(consumption.createdAt, input.from),
				lt(consumption.createdAt, input.to),
			),
		)
		.groupBy(day, consumption.kind)
		.orderBy(day);
}

export async function listCreditUsageBuckets(
	db: DbQueryClient,
	input: { organizationId: string; from: string; to: string; hourly: boolean },
) {
	const consumption = coreTable(db, schemaConsumptions);
	const bucket = sql<string>`substr(${consumption.createdAt}, 1, ${input.hourly ? sql`13` : sql`10`})`;
	return db
		.select({
			bucket: bucket.as("credit_bucket"),
			credits: sql<number>`sum(${consumption.credits})`
				.mapWith(Number)
				.as("credits_used"),
		})
		.from(consumption)
		.where(
			and(
				eq(consumption.organizationId, input.organizationId),
				gt(consumption.periodEnd, input.from),
				lt(consumption.periodStart, input.to),
				gte(consumption.createdAt, input.from),
				lt(consumption.createdAt, input.to),
			),
		)
		.groupBy(sql.raw("credit_bucket"));
}

export async function listPurchasedCreditPacks(
	db: DbQueryClient,
	organizationId: string,
) {
	const pack = coreTable(db, schemaTopUps);
	return db
		.select({
			id: pack.id,
			credits: pack.credits,
			purchasedAt: pack.createdAt,
			expiresAt: pack.expiresAt,
		})
		.from(pack)
		.where(
			and(
				eq(pack.organizationId, organizationId),
				eq(pack.sourceType, "stripe_checkout"),
			),
		)
		.orderBy(desc(pack.createdAt), desc(pack.id));
}
