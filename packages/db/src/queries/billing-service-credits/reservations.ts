/**
 * Admission for managed service operations. Each operation keeps the fixed
 * credit cost of its rate card. Admission is one guarded reservation INSERT
 * against the shared pool plus the optional per-service controls (kill switch,
 * lower monthly limits, provider-spend safety limit).
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	jsonParameter,
	unixTime,
} from "../../core-store/dialect";
import {
	type BillingServiceCreditReservation,
	type BillingServiceKey,
	type BillingServiceOperationKey,
	type BillingServiceRateCard,
	billingServiceCreditReservations as schemaBillingServiceCreditReservations,
	billingServiceRateCards as schemaBillingServiceRateCards,
} from "../../schema/billing-service-credits";
import {
	creditAdmissionPredicate,
	creditCapacityCte,
	creditPoolCte,
	creditRefusalReason,
	getCreditPoolSnapshot,
} from "../billing/credit-pool";
import {
	type BillingServiceCreditReservationDecision,
	getBillingServiceCreditSnapshot,
	serviceCte,
} from "./snapshot";

async function getActiveRateCard(
	db: DbClient,
	serviceKey: BillingServiceKey,
	operationKey: BillingServiceOperationKey,
	now: string,
): Promise<BillingServiceRateCard | null> {
	const billingServiceRateCards = coreTable(db, schemaBillingServiceRateCards);
	const [row] = await db
		.select()
		.from(billingServiceRateCards)
		.where(
			and(
				eq(billingServiceRateCards.serviceKey, serviceKey),
				eq(billingServiceRateCards.operationKey, operationKey),
				eq(billingServiceRateCards.status, "active"),
				sql`${unixTime(db, billingServiceRateCards.effectiveAt)} <= ${unixTime(db, sql`${now}`)}`,
			),
		)
		.orderBy(desc(billingServiceRateCards.version))
		.limit(1);
	return row ?? null;
}

/** Atomically checks the shared pool and service controls, then reserves credits. */
export async function reserveBillingServiceCredits(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		tediId?: string | null;
		userId?: string | null;
		serviceKey: BillingServiceKey;
		operationKey: BillingServiceOperationKey;
		idempotencyKey: string;
		expiresAt: string;
		metadata?: Record<string, JsonValue>;
		now: string;
	},
): Promise<BillingServiceCreditReservationDecision> {
	const billingServiceCreditReservations = coreTable(
		db,
		schemaBillingServiceCreditReservations,
	);
	const tediId = input.tediId ?? null;
	const snapshot = () =>
		getBillingServiceCreditSnapshot(
			db,
			input.organizationId,
			input.serviceKey,
			input.now,
			tediId,
		);
	const [existing] = await db
		.select()
		.from(billingServiceCreditReservations)
		.where(
			and(
				eq(
					billingServiceCreditReservations.idempotencyKey,
					input.idempotencyKey,
				),
				eq(
					billingServiceCreditReservations.organizationId,
					input.organizationId,
				),
			),
		)
		.limit(1);
	if (existing) {
		const rateCard = await getActiveRateCard(
			db,
			existing.serviceKey,
			existing.operationKey,
			existing.createdAt,
		);
		const current = await snapshot();
		if (rateCard && current && existing.status === "reserved")
			return {
				allowed: true,
				replayed: true,
				reservation: existing,
				rateCard,
				snapshot: current,
			};
		return {
			allowed: false,
			code:
				existing.status === "settled"
					? "request_already_settled"
					: "request_already_reserved",
			snapshot: current,
		};
	}

	const rateCard = await getActiveRateCard(
		db,
		input.serviceKey,
		input.operationKey,
		input.now,
	);
	if (!rateCard)
		return { allowed: false, code: "rate_card_unavailable", snapshot: null };

	const subject = { tediId, userId: input.userId };
	const credits = rateCard.creditCost;
	const pool = creditPoolCte(db, {
		organizationId: input.organizationId,
		now: input.now,
		subject,
	});
	const capacity = creditCapacityCte(db, pool, { now: input.now, subject });
	const service = serviceCte(db, pool, {
		serviceKey: input.serviceKey,
		now: input.now,
		tediId,
	});
	await db
		.with(pool, capacity, service)
		.insert(billingServiceCreditReservations)
		.select(
			db
				.select({
					id: sql<string>`${input.id}`.as("id"),
					organizationId: capacity.organizationId,
					planVersionId: capacity.planVersionId,
					rateCardId: sql<string>`${rateCard.id}`.as("rate_card_id"),
					tediId: sql<string | null>`${tediId}`.as("tedi_id"),
					userId: sql<string | null>`${input.userId ?? null}`.as("user_id"),
					serviceKey: sql<BillingServiceKey>`${input.serviceKey}`.as(
						"service_key",
					),
					operationKey:
						sql<BillingServiceOperationKey>`${input.operationKey}`.as(
							"operation_key",
						),
					status: sql<"reserved">`'reserved'`.as("status"),
					creditsReserved: sql<number>`${credits}`.as("credits_reserved"),
					customerValueMicros:
						sql<number>`${rateCard.customerValueMicros * credits}`.as(
							"customer_value_micros",
						),
					providerCostCeilingMicros:
						sql<number>`${rateCard.providerCostCeilingMicros}`.as(
							"provider_cost_ceiling_micros",
						),
					actualProviderCostMicros: sql<null>`NULL`.as(
						"actual_provider_cost_micros",
					),
					providerUsageId: sql<null>`NULL`.as("provider_usage_id"),
					periodStart: capacity.periodStart,
					periodEnd: capacity.periodEnd,
					idempotencyKey: sql<string>`${input.idempotencyKey}`.as(
						"idempotency_key",
					),
					rejectionCode: sql<null>`NULL`.as("rejection_code"),
					expiresAt: sql<string>`${input.expiresAt}`.as("expires_at"),
					settledAt: sql<null>`NULL`.as("settled_at"),
					releasedAt: sql<null>`NULL`.as("released_at"),
					metadata: jsonParameter(db, input.metadata ?? {}).as("metadata"),
					createdAt: sql<string>`${input.now}`.as("created_at"),
					updatedAt: sql<string>`${input.now}`.as("updated_at"),
				})
				.from(capacity)
				.innerJoin(service, sql`1 = 1`)
				.where(
					and(
						creditAdmissionPredicate(capacity, { now: input.now, credits }),
						sql`${service.enabled} = ${booleanValue(db, true)}`,
						sql`(${service.monthlyCreditLimit} IS NULL
							OR ${service.serviceUsed} + ${service.serviceReserved} + ${credits} <= ${service.monthlyCreditLimit})`,
						sql`(CAST(${tediId} AS text) IS NULL OR ${service.perTediMonthlyLimit} IS NULL
							OR ${service.serviceTediUsed} + ${credits} <= ${service.perTediMonthlyLimit})`,
						sql`(${service.providerCostLimitMicros} IS NULL
							OR ${service.providerCostMicros} + ${service.reservedProviderCostMicros} + ${rateCard.providerCostCeilingMicros} <= ${service.providerCostLimitMicros})`,
					),
				),
		)
		.onConflictDoNothing({
			target: billingServiceCreditReservations.idempotencyKey,
		});

	const [reservation] = await db
		.select()
		.from(billingServiceCreditReservations)
		.where(eq(billingServiceCreditReservations.id, input.id))
		.limit(1);
	const current = await snapshot();
	if (reservation && current)
		return {
			allowed: true,
			replayed: false,
			reservation,
			rateCard,
			snapshot: current,
		};
	const poolSnapshot = await getCreditPoolSnapshot(db, {
		organizationId: input.organizationId,
		now: input.now,
		subject,
	});
	const poolRefusal = creditRefusalReason(poolSnapshot, {
		now: input.now,
		credits,
	});
	if (poolRefusal)
		return { allowed: false, code: poolRefusal, snapshot: current };
	if (!current)
		return { allowed: false, code: "billing_not_configured", snapshot: null };
	if (!current.enabled)
		return { allowed: false, code: "service_disabled", snapshot: current };
	if (
		current.monthlyCreditLimit !== null &&
		current.usedCredits + current.reservedCredits + credits >
			current.monthlyCreditLimit
	)
		return {
			allowed: false,
			code: "service_monthly_credit_limit",
			snapshot: current,
		};
	if (
		current.monthlyProviderCostLimitMicros !== null &&
		current.providerCostMicros +
			current.reservedProviderCostMicros +
			rateCard.providerCostCeilingMicros >
			current.monthlyProviderCostLimitMicros
	)
		return { allowed: false, code: "provider_cost_limit", snapshot: current };
	return {
		allowed: false,
		code: "service_tedi_credit_limit",
		snapshot: current,
	};
}

export async function releaseBillingServiceCreditReservation(
	db: DbClient,
	input: {
		reservationId: string;
		organizationId: string;
		reason: string;
		now: string;
	},
): Promise<BillingServiceCreditReservation | null> {
	const billingServiceCreditReservations = coreTable(
		db,
		schemaBillingServiceCreditReservations,
	);
	const [row] = await db
		.update(billingServiceCreditReservations)
		.set({
			status: "released",
			rejectionCode: input.reason,
			releasedAt: input.now,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingServiceCreditReservations.id, input.reservationId),
				eq(
					billingServiceCreditReservations.organizationId,
					input.organizationId,
				),
				eq(billingServiceCreditReservations.status, "reserved"),
			),
		)
		.returning();
	return row ?? null;
}
