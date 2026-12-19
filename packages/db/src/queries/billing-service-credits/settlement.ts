/**
 * Settlement records the provider receipt and, when the provider succeeded,
 * draws the reserved credits from the pool in the same D1 batch. D1 rejects
 * BEGIN, so do not replace these batches with Drizzle transactions.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, exists, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type BillingServiceCreditReservation,
	billingServiceCreditReservations as schemaBillingServiceCreditReservations,
} from "../../schema/billing-service-credits";
import { billingProviderUsage as schemaBillingProviderUsage } from "../../schema/billing-usage";
import { buildCreditConsumptionStatements } from "../billing/credit-consumption";

export interface SettleBillingServiceCreditUsageInput {
	id: string;
	reservationId: string;
	organizationId: string;
	tediId?: string | null;
	providerUsageId: string;
	provider: string;
	model: string;
	providerCostMicros: number;
	providerCostQuality:
		| "estimated"
		| "gateway_reported"
		| "provider_reported"
		| "provider_reconciled";
	providerSucceeded: boolean;
	occurredAt: string;
	metadata?: Record<string, JsonValue>;
	stripeEnvironment?: "test" | "live";
	now: string;
}

/**
 * Atomically records provider cost and either draws the reserved credits from
 * the pool or releases them when the provider failed.
 */
export async function settleBillingServiceCreditUsage(
	db: DbClient,
	input: SettleBillingServiceCreditUsageInput,
): Promise<BillingServiceCreditReservation> {
	const billingServiceCreditReservations = coreTable(
		db,
		schemaBillingServiceCreditReservations,
	);
	const billingProviderUsage = coreTable(db, schemaBillingProviderUsage);
	if (
		!Number.isSafeInteger(input.providerCostMicros) ||
		input.providerCostMicros < 0
	) {
		throw new Error("Provider cost must be a non-negative safe integer");
	}
	const [reservation] = await db
		.select()
		.from(billingServiceCreditReservations)
		.where(
			and(
				eq(billingServiceCreditReservations.id, input.reservationId),
				eq(
					billingServiceCreditReservations.organizationId,
					input.organizationId,
				),
			),
		)
		.limit(1);
	if (!reservation) {
		throw new Error(
			`Service credit reservation not found: ${input.reservationId}`,
		);
	}
	if (reservation.providerUsageId === input.providerUsageId) return reservation;
	if (reservation.status !== "reserved") {
		throw new Error(
			`Service credit reservation is not settleable: ${reservation.status}`,
		);
	}

	const metadata = {
		...input.metadata,
		credentialMode: "managed",
		serviceKey: reservation.serviceKey,
		operationKey: reservation.operationKey,
		rateCardId: reservation.rateCardId,
		creditsDebited: input.providerSucceeded ? reservation.creditsReserved : 0,
		customerValueMicros: input.providerSucceeded
			? reservation.customerValueMicros
			: 0,
		providerSucceeded: input.providerSucceeded,
	};
	const providerUsage = db
		.insert(billingProviderUsage)
		.values({
			id: input.id,
			organizationId: input.organizationId,
			tediId: input.tediId ?? null,
			reservationId: input.reservationId,
			gatewayLogId: null,
			providerUsageId: input.providerUsageId,
			provider: input.provider,
			model: input.model,
			usageKind: "seo_data",
			unit: "units",
			quantity: 1,
			providerCostMicros: input.providerCostMicros,
			providerCostQuality: input.providerCostQuality,
			customerMeteringReady: input.providerSucceeded,
			occurredAt: input.occurredAt,
			metadata,
			createdAt: input.now,
		})
		.onConflictDoNothing();
	const settle = db
		.update(billingServiceCreditReservations)
		.set({
			status: input.providerSucceeded ? "settled" : "released",
			actualProviderCostMicros: input.providerCostMicros,
			providerUsageId: input.providerUsageId,
			rejectionCode: input.providerSucceeded ? null : "provider_failed",
			settledAt: input.providerSucceeded ? input.now : null,
			releasedAt: input.providerSucceeded ? null : input.now,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingServiceCreditReservations.id, input.reservationId),
				eq(
					billingServiceCreditReservations.organizationId,
					input.organizationId,
				),
				sql`${billingServiceCreditReservations.status} = 'reserved'`,
				exists(
					db
						.select({ one: sql`1` })
						.from(billingProviderUsage)
						.where(
							and(
								eq(billingProviderUsage.providerUsageId, input.providerUsageId),
								eq(billingProviderUsage.reservationId, input.reservationId),
							),
						),
				),
			),
		);
	if (input.providerSucceeded) {
		// The credits are drawn only when this batch settled the reservation.
		const consume = buildCreditConsumptionStatements(db, {
			id: crypto.randomUUID(),
			organizationId: input.organizationId,
			kind: "service",
			sourceRef: reservation.id,
			tediId: reservation.tediId,
			userId: reservation.userId,
			periodStart: reservation.periodStart,
			periodEnd: reservation.periodEnd,
			credits: db
				.select({ credits: billingServiceCreditReservations.creditsReserved })
				.from(billingServiceCreditReservations)
				.where(
					and(
						eq(billingServiceCreditReservations.id, reservation.id),
						eq(billingServiceCreditReservations.status, "settled"),
						eq(
							billingServiceCreditReservations.providerUsageId,
							input.providerUsageId,
						),
					),
				),
			now: input.now,
			stripeEnvironment: input.stripeEnvironment,
		});
		await db.batch([providerUsage, settle, ...consume]);
	} else {
		await db.batch([providerUsage, settle]);
	}

	const [settled] = await db
		.select()
		.from(billingServiceCreditReservations)
		.where(eq(billingServiceCreditReservations.id, input.reservationId))
		.limit(1);
	if (!settled || settled.providerUsageId !== input.providerUsageId) {
		throw new Error("Failed to settle managed service credits");
	}
	return settled;
}
