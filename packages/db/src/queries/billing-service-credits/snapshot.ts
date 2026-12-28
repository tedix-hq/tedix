/**
 * Managed service operations (SEO) draw from the organization credit pool.
 * This module reads one service's use, holds and controls in the pool's
 * period and defines the admission decision shapes.
 */

import { type AnyColumn, and, eq, gt, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import {
	billingServiceCreditControls,
	billingServiceCreditReservations,
	billingServiceRateCards,
	billingProviderUsage,
} from "../../schema-pg/tables/billing";
import type { BillingServiceKey } from "../../schema/billing-service-credits";
import {
	type CreditRefusalCode,
	type CreditPoolCte,
	creditCapacityCte,
	creditPoolCte,
} from "../billing/credit-pool";

export interface BillingServiceCreditSnapshot {
	serviceKey: BillingServiceKey;
	status: "trial" | "active" | "past_due" | "cancelled" | "suspended";
	planVersionId: string;
	periodStart: string;
	periodEnd: string;
	/** Credits the plan (or the operator override) includes each month. */
	includedCredits: number;
	/** The monthly pay-as-you-go limit in EUR micros; null while it is off. */
	payAsYouGoLimitMicros: number | null;
	/** Credits this service used this period. */
	usedCredits: number;
	reservedCredits: number;
	/** Credits left in the shared organization pool. */
	availableCredits: number;
	enabled: boolean;
	monthlyCreditLimit: number | null;
	perTediMonthlyLimit: number | null;
	monthlyProviderCostLimitMicros: number | null;
	providerCostMicros: number;
	reservedProviderCostMicros: number;
}

export type BillingServiceCreditDenialCode =
	| CreditRefusalCode
	| "service_disabled"
	| "rate_card_unavailable"
	| "request_already_reserved"
	| "request_already_settled"
	| "service_monthly_credit_limit"
	| "service_tedi_credit_limit"
	| "provider_cost_limit";

export type BillingServiceCreditReservationDecision =
	| {
			allowed: true;
			replayed: boolean;
			reservation: typeof billingServiceCreditReservations.$inferSelect;
			rateCard: typeof billingServiceRateCards.$inferSelect;
			snapshot: BillingServiceCreditSnapshot;
	  }
	| {
			allowed: false;
			code: BillingServiceCreditDenialCode;
			snapshot: BillingServiceCreditSnapshot | null;
	  };

/**
 * Over `pool`: this service's use, holds and controls in the pool's period.
 * `tediId` scopes the per-tedi figure.
 */
export function serviceCte(
	db: DbClient,
	pool: CreditPoolCte,
	input: { serviceKey: BillingServiceKey; now: string; tediId: string | null },
) {
	const serviceHeld = alias(billingServiceCreditReservations, "service_held");
	const serviceUsage = alias(billingProviderUsage, "service_usage");
	const serviceControl = alias(billingServiceCreditControls, "service_control");
	const live = and(
		eq(serviceHeld.status, "reserved"),
		gt(serviceHeld.expiresAt, input.now),
	);
	const held = (amount: SQL | AnyColumn, filter: SQL | undefined) =>
		sql<number>`COALESCE((${db
			.select({ total: sql`SUM(${amount})` })
			.from(serviceHeld)
			.where(
				and(
					sql`${serviceHeld.organizationId} = ${pool.organizationId}`,
					eq(serviceHeld.serviceKey, input.serviceKey),
					sql`${serviceHeld.periodStart} = ${pool.periodStart}`,
					filter,
				),
			)}), 0)`;
	const providerCost = db
		.select({ total: sql`SUM(${serviceUsage.providerCostMicros})` })
		.from(serviceUsage)
		.where(
			and(
				sql`${serviceUsage.organizationId} = ${pool.organizationId}`,
				eq(serviceUsage.usageKind, "seo_data"),
				sql`${serviceUsage.metadata}->>'credentialMode' = 'managed'`,
				sql`${serviceUsage.occurredAt} >= ${pool.periodStart}`,
				sql`${serviceUsage.occurredAt} < ${pool.periodEnd}`,
			),
		);
	return db.$with("service").as(
		db
			.select({
				enabled: sql<boolean>`COALESCE(${serviceControl.enabled}, true)`.as(
					"enabled",
				),
				monthlyCreditLimit: sql<
					number | null
				>`${serviceControl.monthlyCreditLimit}`.as("monthly_credit_limit"),
				perTediMonthlyLimit: sql<
					number | null
				>`${serviceControl.perTediMonthlyLimit}`.as("per_tedi_monthly_limit"),
				providerCostLimitMicros: sql<
					number | null
				>`${serviceControl.monthlyProviderCostLimitMicros}`.as(
					"provider_cost_limit_micros",
				),
				serviceUsed: held(
					serviceHeld.creditsReserved,
					eq(serviceHeld.status, "settled"),
				).as("service_used"),
				serviceReserved: held(serviceHeld.creditsReserved, live).as(
					"service_reserved",
				),
				serviceTediUsed: held(
					serviceHeld.creditsReserved,
					and(
						sql`${serviceHeld.tediId} = ${input.tediId}`,
						or(eq(serviceHeld.status, "settled"), live),
					),
				).as("service_tedi_used"),
				providerCostMicros: sql<number>`COALESCE((${providerCost}), 0)`.as(
					"provider_cost_micros",
				),
				reservedProviderCostMicros: held(
					serviceHeld.providerCostCeilingMicros,
					live,
				).as("reserved_provider_cost_micros"),
			})
			.from(pool)
			.leftJoin(
				serviceControl,
				and(
					sql`${serviceControl.organizationId} = ${pool.organizationId}`,
					eq(serviceControl.serviceKey, input.serviceKey),
				),
			),
	);
}

export async function getBillingServiceCreditSnapshot(
	db: DbClient,
	organizationId: string,
	serviceKey: BillingServiceKey,
	now: string,
	tediId: string | null = null,
): Promise<BillingServiceCreditSnapshot | null> {
	const pool = creditPoolCte(db, { organizationId, now });
	const capacity = creditCapacityCte(db, pool, { now });
	const service = serviceCte(db, pool, { serviceKey, now, tediId });
	const [row] = await db
		.with(pool, capacity, service)
		.select({
			status: capacity.status,
			planVersionId: capacity.planVersionId,
			periodStart: capacity.periodStart,
			periodEnd: capacity.periodEnd,
			includedCredits: capacity.includedCredits,
			payAsYouGoLimitMicros: sql<
				number | null
			>`CASE WHEN ${capacity.paygEnabled} THEN ${capacity.paygCapMicros} END`.as(
				"pay_as_you_go_limit_micros",
			),
			availableCredits: capacity.availableCredits,
			enabled: service.enabled,
			monthlyCreditLimit: service.monthlyCreditLimit,
			perTediMonthlyLimit: service.perTediMonthlyLimit,
			providerCostLimitMicros: service.providerCostLimitMicros,
			serviceUsed: service.serviceUsed,
			serviceReserved: service.serviceReserved,
			providerCostMicros: service.providerCostMicros,
			reservedProviderCostMicros: service.reservedProviderCostMicros,
		})
		.from(capacity)
		.innerJoin(service, sql`1 = 1`)
		.limit(1);
	if (!row) return null;
	const nullable = (value: unknown) =>
		value === null || value === undefined ? null : Number(value);
	return {
		serviceKey,
		status: row.status,
		planVersionId: String(row.planVersionId),
		periodStart: String(row.periodStart),
		periodEnd: String(row.periodEnd),
		includedCredits: Number(row.includedCredits),
		payAsYouGoLimitMicros: nullable(row.payAsYouGoLimitMicros),
		usedCredits: Number(row.serviceUsed ?? 0),
		reservedCredits: Number(row.serviceReserved ?? 0),
		availableCredits: Math.max(Number(row.availableCredits ?? 0), 0),
		enabled: row.enabled,
		monthlyCreditLimit: nullable(row.monthlyCreditLimit),
		perTediMonthlyLimit: nullable(row.perTediMonthlyLimit),
		monthlyProviderCostLimitMicros: nullable(row.providerCostLimitMicros),
		providerCostMicros: Number(row.providerCostMicros ?? 0),
		reservedProviderCostMicros: Number(row.reservedProviderCostMicros ?? 0),
	};
}
