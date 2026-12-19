/**
 * Managed service operations (SEO) draw from the organization credit pool.
 * This module reads one service's use, holds and controls in the pool's
 * period and defines the admission decision shapes.
 */

import { type AnyColumn, and, eq, gt, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { booleanValue, jsonRead } from "../../core-store/dialect";
import {
	type BillingServiceCreditReservation,
	type BillingServiceKey,
	type BillingServiceRateCard,
	billingServiceCreditControls as schemaBillingServiceCreditControls,
	billingServiceCreditReservations as schemaBillingServiceCreditReservations,
} from "../../schema/billing-service-credits";
import { billingProviderUsage as schemaBillingProviderUsage } from "../../schema/billing-usage";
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
			reservation: BillingServiceCreditReservation;
			rateCard: BillingServiceRateCard;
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
	const serviceHeld = alias(
		coreTable(db, schemaBillingServiceCreditReservations),
		"service_held",
	);
	const serviceUsage = alias(
		coreTable(db, schemaBillingProviderUsage),
		"service_usage",
	);
	const serviceControl = alias(
		coreTable(db, schemaBillingServiceCreditControls),
		"service_control",
	);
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
				sql`${jsonRead(db, serviceUsage.metadata, ["credentialMode"])} = 'managed'`,
				sql`${serviceUsage.occurredAt} >= ${pool.periodStart}`,
				sql`${serviceUsage.occurredAt} < ${pool.periodEnd}`,
			),
		);
	return db.$with("service").as(
		db
			.select({
				enabled:
					sql<number>`COALESCE(${serviceControl.enabled}, ${booleanValue(db, true)})`.as(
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
		usedCredits: Number(row.serviceUsed ?? 0),
		reservedCredits: Number(row.serviceReserved ?? 0),
		availableCredits: Math.max(Number(row.availableCredits ?? 0), 0),
		enabled: Number(row.enabled) === 1,
		monthlyCreditLimit: nullable(row.monthlyCreditLimit),
		perTediMonthlyLimit: nullable(row.perTediMonthlyLimit),
		monthlyProviderCostLimitMicros: nullable(row.providerCostLimitMicros),
		providerCostMicros: Number(row.providerCostMicros ?? 0),
		reservedProviderCostMicros: Number(row.reservedProviderCostMicros ?? 0),
	};
}
