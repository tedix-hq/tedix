/**
 * Recording credit consumption against the organization credit pool: the
 * batch statements that split and apply one settled call.
 */

import { CREDIT_VALUE_EUR_MICROS } from "@tedix/api-contract/utils/credit-pricing";
import { and, eq, gt, type SQL, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import type { BillingCreditKind } from "../../schema/billing-credits";
import {
	billingAccounts,
	billingCreditConsumptions,
	billingCreditMeterOutbox,
	billingCreditTopUps,
	billingCreditUsageTotals,
} from "../../schema-pg/tables/billing";
import { buildCreditNoticeStatements } from "./credit-notice-statements";
import {
	creditAdmissionPredicate,
	creditCapacityCte,
	creditPoolCte,
	usageResetCutoffQuery,
} from "./credit-pool";
import { liveAtSql } from "./usage-window";

export interface CreditConsumptionInput {
	/** Fresh per attempt; a duplicate source inserts nothing and later statements no-op. */
	id: string;
	organizationId: string;
	kind: BillingCreditKind;
	sourceRef: string;
	tediId?: string | null;
	userId?: string | null;
	periodStart: string;
	periodEnd: string;
	/** A literal credit count, or a scalar subquery reading it from this batch's row. */
	credits: number | SQLWrapper;
	now: string;
	stripeEnvironment?: "test" | "live";
	/** When set, the insert is refused unless the pool admits the credits now. */
	admit?: boolean;
	/** A meter must recompute if a reset won the account lock. */
	usageResetFence?: { throughMs: number | null };
}

const CREDIT_METER_EVENT = "tedix_credits";

/**
 * The batch statements that record one consumption and apply it: insert
 * the split row, draw top-ups soonest-expiring first, add to the period
 * totals for the organization, tedi and member, raise the 80%/100% notices,
 * and queue pay-as-you-go credits for the Stripe meter. Statements after the
 * insert read the new row by id, so a duplicate source changes nothing.
 */
export function buildCreditConsumptionStatements(
	db: DbClient,
	input: CreditConsumptionInput,
) {
	const subject = { tediId: input.tediId, userId: input.userId };
	// An untyped literal in the Postgres CTE projection defaults to text.
	const amount = sql<number>`(${input.credits})::bigint`;
	const pool = creditPoolCte(db, {
		organizationId: input.organizationId,
		now: input.now,
		subject,
	});
	const capacity = creditCapacityCte(db, pool, { now: input.now, subject });
	// Wallet flushes and direct settlements share one allowance. Take the
	// organization lock in a separate statement so the next statement sees
	// the preceding batch's committed spend under Postgres READ COMMITTED.
	const accountQuery = db
		.select({ id: billingAccounts.organizationId })
		.from(billingAccounts)
		.where(eq(billingAccounts.organizationId, input.organizationId));
	const lockAccount = (
		accountQuery as typeof accountQuery & {
			for(strength: "no key update"): typeof accountQuery;
		}
	).for("no key update");
	// A late wallet flush can belong to a prior period.
	const periodTotal = (
		column:
			| typeof billingCreditUsageTotals.includedCredits
			| typeof billingCreditUsageTotals.paygChargeMicros,
	) =>
		db
			.select({ used: column })
			.from(billingCreditUsageTotals)
			.where(
				and(
					eq(billingCreditUsageTotals.organizationId, input.organizationId),
					eq(billingCreditUsageTotals.periodStart, input.periodStart),
					eq(billingCreditUsageTotals.subjectKind, "organization"),
					eq(billingCreditUsageTotals.subjectKey, "organization"),
				),
			);
	const periodIncludedUsed = periodTotal(
		billingCreditUsageTotals.includedCredits,
	);
	const charged = periodTotal(billingCreditUsageTotals.paygChargeMicros);
	const split = db.$with("split").as(
		db
			.select({
				organizationId: capacity.organizationId,
				status: capacity.status,
				periodStart: capacity.periodStart,
				periodEnd: capacity.periodEnd,
				accessEndsAt: capacity.accessEndsAt,
				availableCredits: capacity.availableCredits,
				tediCap: capacity.tediCap,
				tediUsed: capacity.tediUsed,
				memberCap: capacity.memberCap,
				memberUsed: capacity.memberUsed,
				// Keep all usage in the ledger. Only whole credits that fit
				// under the remaining cap may be sent to the meter.
				billable:
					sql<number>`CASE WHEN ${capacity.paygEnabled} THEN GREATEST(${capacity.paygCapMicros} - COALESCE((${charged}),0),0) / ${CREDIT_VALUE_EUR_MICROS}::bigint ELSE 0 END`.as(
						"billable",
					),
				topUpRemaining: capacity.topUpRemaining,
				amount: sql<number>`${amount}`.as("amount"),
				includedPart:
					sql<number>`LEAST(${amount}, GREATEST(${capacity.includedCredits} - COALESCE((${periodIncludedUsed}), 0), 0))`.as(
						"included_part",
					),
			})
			.from(capacity),
	);
	const topUpPart = sql<number>`LEAST(${split.amount} - ${split.includedPart}, ${split.topUpRemaining})`;
	const paygPart = sql<number>`${split.amount} - ${split.includedPart} - ${topUpPart}`;
	const insert = db
		.with(pool, capacity, split)
		.insert(billingCreditConsumptions)
		.select(
			db
				.select({
					id: sql<string>`${input.id}`.as("id"),
					organizationId: split.organizationId,
					tediId: sql<string | null>`${input.tediId ?? null}`.as("tedi_id"),
					userId: sql<string | null>`${input.userId ?? null}`.as("user_id"),
					kind: sql<BillingCreditKind>`${input.kind}`.as("kind"),
					sourceRef: sql<string>`${input.sourceRef}`.as("source_ref"),
					periodStart: sql<string>`${input.periodStart}`.as(
						"consumption_period_start",
					),
					periodEnd: sql<string>`${input.periodEnd}`.as(
						"consumption_period_end",
					),
					credits: split.amount,
					includedCredits: split.includedPart,
					topUpCredits: sql<number>`${topUpPart}`.as("top_up_credits"),
					paygCredits: sql<number>`${paygPart}`.as("payg_credits"),
					paygChargeMicros:
						sql<number>`LEAST((${paygPart}), ${split.billable}) * ${CREDIT_VALUE_EUR_MICROS}`.as(
							"payg_charge_micros",
						),
					createdAt: sql<string>`${input.now}`.as("created_at"),
				})
				.from(split)
				.where(
					and(
						sql`${split.amount} >= 0`,
						input.usageResetFence
							? sql`(${usageResetCutoffQuery(db, input)}) IS NOT DISTINCT FROM ${input.usageResetFence.throughMs}::bigint`
							: undefined,
						input.admit
							? creditAdmissionPredicate(split, {
									now: input.now,
									credits: split.amount,
								})
							: undefined,
					),
				),
		)
		.onConflictDoNothing({
			target: [
				billingCreditConsumptions.kind,
				billingCreditConsumptions.sourceRef,
			],
		});

	const need = db
		.select({ credits: billingCreditConsumptions.topUpCredits })
		.from(billingCreditConsumptions)
		.where(eq(billingCreditConsumptions.id, input.id));
	const ordered = db.$with("ordered").as(
		db
			.select({
				topUpId: sql<string>`${billingCreditTopUps.id}`.as("top_up_id"),
				remaining:
					sql<number>`${billingCreditTopUps.credits} - ${billingCreditTopUps.consumedCredits}`.as(
						"remaining",
					),
				before:
					sql<number>`COALESCE(SUM(${billingCreditTopUps.credits} - ${billingCreditTopUps.consumedCredits}) OVER (
					ORDER BY ${billingCreditTopUps.expiresAt}, ${billingCreditTopUps.id}
					ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
				), 0)`.as("before_credits"),
			})
			.from(billingCreditTopUps)
			.where(
				and(
					eq(billingCreditTopUps.organizationId, input.organizationId),
					sql`${billingCreditTopUps.consumedCredits} < ${billingCreditTopUps.credits}`,
					liveAtSql(billingCreditTopUps.expiresAt, input.now),
				),
			),
	);
	const drawTopUps = db
		.with(ordered)
		.update(billingCreditTopUps)
		.set({
			consumedCredits: sql`${billingCreditTopUps.consumedCredits} + LEAST(${ordered.remaining}, (${need}) - ${ordered.before})`,
			updatedAt: input.now,
		})
		.from(ordered)
		.where(
			and(
				sql`${billingCreditTopUps.id} = ${ordered.topUpId}`,
				sql`${ordered.before} < COALESCE((${need}), 0)`,
			),
		);

	const consumption = billingCreditConsumptions;
	const addTotals = (
		subjectKind: "organization" | "tedi" | "member",
		key: SQL,
		filter?: SQL,
	) =>
		db
			.insert(billingCreditUsageTotals)
			.select(
				db
					.select({
						organizationId: consumption.organizationId,
						periodStart: consumption.periodStart,
						periodEnd: consumption.periodEnd,
						subjectKind: sql<typeof subjectKind>`${subjectKind}`.as(
							"subject_kind",
						),
						subjectKey: sql<string>`${key}`.as("subject_key"),
						aiCredits:
							sql<number>`CASE ${consumption.kind} WHEN 'ai' THEN ${consumption.credits} ELSE 0 END`.as(
								"ai_credits",
							),
						codeRunCredits:
							sql<number>`CASE ${consumption.kind} WHEN 'code_run' THEN ${consumption.credits} ELSE 0 END`.as(
								"code_run_credits",
							),
						serviceCredits:
							sql<number>`CASE ${consumption.kind} WHEN 'service' THEN ${consumption.credits} ELSE 0 END`.as(
								"service_credits",
							),
						includedCredits: consumption.includedCredits,
						topUpCredits: consumption.topUpCredits,
						paygCredits: consumption.paygCredits,
						paygChargeMicros: consumption.paygChargeMicros,
						updatedAt: sql<string>`${input.now}`.as("updated_at"),
					})
					.from(consumption)
					.where(and(eq(consumption.id, input.id), filter)),
			)
			.onConflictDoUpdate({
				target: [
					billingCreditUsageTotals.organizationId,
					billingCreditUsageTotals.periodStart,
					billingCreditUsageTotals.subjectKind,
					billingCreditUsageTotals.subjectKey,
				],
				set: {
					aiCredits: sql`${billingCreditUsageTotals.aiCredits} + excluded.ai_credits`,
					codeRunCredits: sql`${billingCreditUsageTotals.codeRunCredits} + excluded.code_run_credits`,
					serviceCredits: sql`${billingCreditUsageTotals.serviceCredits} + excluded.service_credits`,
					includedCredits: sql`${billingCreditUsageTotals.includedCredits} + excluded.included_credits`,
					topUpCredits: sql`${billingCreditUsageTotals.topUpCredits} + excluded.top_up_credits`,
					paygCredits: sql`${billingCreditUsageTotals.paygCredits} + excluded.payg_credits`,
					paygChargeMicros: sql`${billingCreditUsageTotals.paygChargeMicros} + excluded.payg_charge_micros`,
					updatedAt: sql`excluded.updated_at`,
				},
			});

	const meterAccount = alias(billingAccounts, "meter_account");
	const meter = db
		.insert(billingCreditMeterOutbox)
		.select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					organizationId: consumption.organizationId,
					consumptionId: sql<string>`${consumption.id}`.as("consumption_id"),
					stripeCustomerId: sql<string>`${meterAccount.stripeCustomerId}`.as(
						"stripe_customer_id",
					),
					stripeEnvironment: sql<
						"test" | "live"
					>`${input.stripeEnvironment ?? "live"}`.as("stripe_environment"),
					eventName: sql<string>`${CREDIT_METER_EVENT}`.as("event_name"),
					quantity:
						sql<number>`${consumption.paygChargeMicros} / ${CREDIT_VALUE_EUR_MICROS}::bigint`.as(
							"quantity",
						),
					idempotencyKey: sql<string>`'credit-meter:' || ${consumption.id}`.as(
						"idempotency_key",
					),
					status: sql<"pending">`'pending'`.as("status"),
					attemptCount: sql<number>`0`.as("attempt_count"),
					nextAttemptAt: sql<string>`${input.now}`.as("next_attempt_at"),
					leaseExpiresAt: sql<null>`NULL`.as("lease_expires_at"),
					stripeEventId: sql<null>`NULL`.as("stripe_event_id"),
					lastError: sql<null>`NULL`.as("last_error"),
					sentAt: sql<null>`NULL`.as("sent_at"),
					createdAt: sql<string>`${input.now}`.as("meter_created_at"),
					updatedAt: sql<string>`${input.now}`.as("meter_updated_at"),
				})
				.from(consumption)
				.innerJoin(
					meterAccount,
					eq(meterAccount.organizationId, consumption.organizationId),
				)
				.where(
					and(
						eq(consumption.id, input.id),
						gt(consumption.paygChargeMicros, 0),
						eq(meterAccount.billingMode, "stripe"),
						sql`${meterAccount.stripeCustomerId} IS NOT NULL`,
						eq(
							meterAccount.stripeEnvironment,
							input.stripeEnvironment ?? "live",
						),
					),
				),
		)
		.onConflictDoNothing();

	return [
		lockAccount,
		insert,
		drawTopUps,
		addTotals("organization", sql`'organization'`),
		addTotals(
			"tedi",
			sql`${consumption.tediId}`,
			sql`${consumption.tediId} IS NOT NULL`,
		),
		addTotals(
			"member",
			sql`${consumption.userId}`,
			sql`${consumption.userId} IS NOT NULL`,
		),
		...buildCreditNoticeStatements(db, input),
		meter,
	] as const;
}
