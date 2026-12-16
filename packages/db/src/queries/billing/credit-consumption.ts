/**
 * Recording credit consumption against the organization credit pool: the
 * batch statements that split and apply one settled call, and code-run
 * admission that consumes credits up front.
 */

import {
	CREDIT_NOTICE_THRESHOLDS,
	CREDIT_VALUE_EUR_MICROS,
	type CreditNoticeThreshold,
} from "@tedix/api-contract/utils/credit-pricing";
import {
	and,
	eq,
	exists,
	gt,
	type SQL,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	billingAccounts as schemaBillingAccounts,
	billingPlanVersions as schemaBillingPlanVersions,
} from "../../schema/billing";
import {
	type BillingCreditKind,
	billingCreditCaps as schemaBillingCreditCaps,
	billingCreditConsumptions as schemaBillingCreditConsumptions,
	billingCreditMeterOutbox as schemaBillingCreditMeterOutbox,
	billingCreditNotices as schemaBillingCreditNotices,
	billingMemberCreditNotices as schemaBillingMemberCreditNotices,
	billingMemberCreditTopUps as schemaBillingMemberCreditTopUps,
	billingCreditTopUps as schemaBillingCreditTopUps,
	billingCreditUsageTotals as schemaBillingCreditUsageTotals,
} from "../../schema/billing-credits";
import { liveAtSql } from "./usage-window";
import {
	type CreditRefusalCode,
	creditAdmissionPredicate,
	creditCapacityCte,
	creditPoolCte,
	creditRefusalReason,
	getCreditPoolSnapshot,
} from "./credit-pool";
import { sqlMax, sqlMin } from "./credit-sql";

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
}

const CREDIT_METER_EVENT = "tedix_credits";

/**
 * The D1 batch statements that record one consumption and apply it: insert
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
	const amount = sql<number>`(${input.credits})`;
	const pool = creditPoolCte(db, {
		organizationId: input.organizationId,
		now: input.now,
		subject,
	});
	const capacity = creditCapacityCte(db, pool, { now: input.now, subject });
	const billingCreditUsageTotals = coreTable(
		db,
		schemaBillingCreditUsageTotals,
	);
	const billingCreditConsumptions = coreTable(
		db,
		schemaBillingCreditConsumptions,
	);
	const billingCreditTopUps = coreTable(db, schemaBillingCreditTopUps);
	const periodIncludedUsed = db
		.select({ used: billingCreditUsageTotals.includedCredits })
		.from(billingCreditUsageTotals)
		.where(
			and(
				eq(billingCreditUsageTotals.organizationId, input.organizationId),
				eq(billingCreditUsageTotals.periodStart, input.periodStart),
				eq(billingCreditUsageTotals.subjectKind, "organization"),
				eq(billingCreditUsageTotals.subjectKey, "organization"),
			),
		);
	const split = db.$with("split").as(
		db
			.select({
				organizationId: capacity.organizationId,
				status: capacity.status,
				periodStart: capacity.periodStart,
				periodEnd: capacity.periodEnd,
				availableCredits: capacity.availableCredits,
				tediCap: capacity.tediCap,
				tediUsed: capacity.tediUsed,
				memberCap: capacity.memberCap,
				memberUsed: capacity.memberUsed,
				paygEnabled: capacity.paygEnabled,
				topUpRemaining: capacity.topUpRemaining,
				amount: sql<number>`${amount}`.as("amount"),
				includedPart: sql<number>`${sqlMin(
					db,
					amount,
					sqlMax(
						db,
						sql`${capacity.includedCredits} - COALESCE((${periodIncludedUsed}), 0)`,
						sql`0`,
					),
				)}`.as("included_part"),
			})
			.from(capacity),
	);
	const topUpPart = sql<number>`${sqlMin(
		db,
		sql`${split.amount} - ${split.includedPart}`,
		split.topUpRemaining,
	)}`;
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
						sql<number>`CASE WHEN ${split.paygEnabled} THEN (${paygPart}) * ${CREDIT_VALUE_EUR_MICROS} ELSE 0 END`.as(
							"payg_charge_micros",
						),
					createdAt: sql<string>`${input.now}`.as("created_at"),
				})
				.from(split)
				.where(
					and(
						sql`${split.amount} >= 0`,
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
					liveAtSql(db, "billing_credit_top_ups.expires_at", input.now),
				),
			),
	);
	const drawTopUps = db
		.with(ordered)
		.update(billingCreditTopUps)
		.set({
			consumedCredits: sql`${billingCreditTopUps.consumedCredits} + ${sqlMin(db, ordered.remaining, sql`(${need}) - ${ordered.before}`)}`,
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

	const total = alias(billingCreditUsageTotals, "notice_total");
	const noticeAccount = alias(
		coreTable(db, schemaBillingAccounts),
		"notice_account",
	);
	const noticePlan = alias(
		coreTable(db, schemaBillingPlanVersions),
		"notice_plan",
	);
	const billingCreditNotices = coreTable(db, schemaBillingCreditNotices);
	const raiseNotice = (threshold: CreditNoticeThreshold) =>
		db
			.insert(billingCreditNotices)
			.select(
				db
					.select({
						organizationId: total.organizationId,
						periodStart: total.periodStart,
						threshold: sql<number>`${threshold}`.as("threshold"),
						reachedAt: sql<string>`${input.now}`.as("reached_at"),
					})
					.from(total)
					.innerJoin(
						noticeAccount,
						eq(noticeAccount.organizationId, total.organizationId),
					)
					.innerJoin(noticePlan, eq(noticePlan.id, noticeAccount.planVersionId))
					.where(
						and(
							eq(total.organizationId, input.organizationId),
							eq(total.periodStart, input.periodStart),
							eq(total.subjectKind, "organization"),
							eq(total.subjectKey, "organization"),
							exists(
								db
									.select({ one: sql`1` })
									.from(billingCreditConsumptions)
									.where(eq(billingCreditConsumptions.id, input.id)),
							),
							sql`(${total.aiCredits} + ${total.codeRunCredits} + ${total.serviceCredits}) * 100
								>= ${threshold} * COALESCE(${noticeAccount.includedCreditsOverride}, ${noticePlan.includedMonthlyCredits})`,
						),
					),
			)
			.onConflictDoNothing();

	const memberNoticeTotal = alias(
		billingCreditUsageTotals,
		"member_notice_total",
	);
	const memberNoticeCap = alias(
		coreTable(db, schemaBillingCreditCaps),
		"member_notice_cap",
	);
	const memberNoticeTopUp = alias(
		coreTable(db, schemaBillingMemberCreditTopUps),
		"member_notice_top_up",
	);
	const billingMemberCreditNotices = coreTable(
		db,
		schemaBillingMemberCreditNotices,
	);
	const memberCapRow = db
		.select({ cap: memberNoticeCap.monthlyCapCredits })
		.from(memberNoticeCap)
		.where(
			and(
				eq(memberNoticeCap.organizationId, memberNoticeTotal.organizationId),
				eq(memberNoticeCap.subjectKind, "member"),
				sql`${memberNoticeCap.subjectKey} = ${memberNoticeTotal.subjectKey}`,
			),
		);
	const memberTopUpRow = db
		.select({ total: sql`SUM(${memberNoticeTopUp.credits})` })
		.from(memberNoticeTopUp)
		.where(
			and(
				eq(memberNoticeTopUp.organizationId, memberNoticeTotal.organizationId),
				eq(memberNoticeTopUp.periodStart, memberNoticeTotal.periodStart),
				sql`${memberNoticeTopUp.userId} = ${memberNoticeTotal.subjectKey}`,
			),
		);
	/** The member's own cap or the account default, plus period top-ups. */
	const memberCapBase = sql`COALESCE((${memberCapRow}), ${noticeAccount.defaultMemberCapCredits})`;
	const memberCapEffective = sql`(${memberCapBase}) + COALESCE((${memberTopUpRow}), 0)`;
	const raiseMemberNotice = (threshold: CreditNoticeThreshold) =>
		db
			.insert(billingMemberCreditNotices)
			.select(
				db
					.select({
						organizationId: memberNoticeTotal.organizationId,
						periodStart: memberNoticeTotal.periodStart,
						userId: memberNoticeTotal.subjectKey,
						threshold: sql<number>`${threshold}`.as("member_notice_threshold"),
						reachedAt: sql<string>`${input.now}`.as("member_notice_reached_at"),
					})
					.from(memberNoticeTotal)
					.innerJoin(
						noticeAccount,
						eq(noticeAccount.organizationId, memberNoticeTotal.organizationId),
					)
					.where(
						and(
							eq(memberNoticeTotal.organizationId, input.organizationId),
							eq(memberNoticeTotal.periodStart, input.periodStart),
							eq(memberNoticeTotal.subjectKind, "member"),
							exists(
								db
									.select({ one: sql`1` })
									.from(billingCreditConsumptions)
									.where(
										and(
											eq(billingCreditConsumptions.id, input.id),
											sql`${billingCreditConsumptions.userId} = ${memberNoticeTotal.subjectKey}`,
										),
									),
							),
							sql`${memberCapBase} IS NOT NULL`,
							sql`(${memberNoticeTotal.aiCredits} + ${memberNoticeTotal.codeRunCredits} + ${memberNoticeTotal.serviceCredits}) * 100
								>= ${threshold} * (${memberCapEffective})`,
						),
					),
			)
			.onConflictDoNothing();

	const meterAccount = alias(
		coreTable(db, schemaBillingAccounts),
		"meter_account",
	);
	const billingCreditMeterOutbox = coreTable(
		db,
		schemaBillingCreditMeterOutbox,
	);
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
					quantity: sql<number>`${consumption.paygCredits}`.as("quantity"),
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
		raiseNotice(CREDIT_NOTICE_THRESHOLDS[0]),
		raiseNotice(CREDIT_NOTICE_THRESHOLDS[1]),
		raiseMemberNotice(CREDIT_NOTICE_THRESHOLDS[0]),
		raiseMemberNotice(CREDIT_NOTICE_THRESHOLDS[1]),
		meter,
	] as const;
}

/** Has this consumption id been recorded? One read after the batch. */
async function creditConsumptionRecorded(
	db: DbClient,
	id: string,
): Promise<boolean> {
	const billingCreditConsumptions = coreTable(
		db,
		schemaBillingCreditConsumptions,
	);
	const rows = await db
		.select({ id: billingCreditConsumptions.id })
		.from(billingCreditConsumptions)
		.where(eq(billingCreditConsumptions.id, id))
		.limit(1);
	return rows.length > 0;
}

export interface CodeRunAdmissionInput {
	organizationId: string;
	/** Stable per execution; a retried execution is charged once. */
	executionId: string;
	tediId?: string | null;
	userId?: string | null;
	credits: number;
	now: string;
	stripeEnvironment?: "test" | "live";
}

export type CodeRunAdmissionDecision =
	| { allowed: true; replayed: boolean; credits: number }
	| { allowed: false; code: CreditRefusalCode };

/**
 * Admit and charge one tool run in a single D1 batch: the consumption row is
 * inserted only while the pool, tedi cap and member cap all have room.
 */
export async function admitCodeRun(
	db: DbClient,
	input: CodeRunAdmissionInput,
): Promise<CodeRunAdmissionDecision> {
	const billingCreditConsumptions = coreTable(
		db,
		schemaBillingCreditConsumptions,
	);
	const [existing] = await db
		.select({ credits: billingCreditConsumptions.credits })
		.from(billingCreditConsumptions)
		.where(
			and(
				eq(billingCreditConsumptions.kind, "code_run"),
				eq(billingCreditConsumptions.sourceRef, input.executionId),
				eq(billingCreditConsumptions.organizationId, input.organizationId),
			),
		)
		.limit(1);
	if (existing)
		return { allowed: true, replayed: true, credits: existing.credits };
	const subject = { tediId: input.tediId, userId: input.userId };
	const snapshot = await getCreditPoolSnapshot(db, {
		organizationId: input.organizationId,
		now: input.now,
		subject,
	});
	if (!snapshot) return { allowed: false, code: "billing_not_configured" };
	const id = crypto.randomUUID();
	await db.batch(
		buildCreditConsumptionStatements(db, {
			id,
			organizationId: input.organizationId,
			kind: "code_run",
			sourceRef: input.executionId,
			tediId: input.tediId,
			userId: input.userId,
			periodStart: snapshot.periodStart,
			periodEnd: snapshot.periodEnd,
			credits: input.credits,
			now: input.now,
			stripeEnvironment: input.stripeEnvironment,
			admit: true,
		}),
	);
	if (await creditConsumptionRecorded(db, id))
		return { allowed: true, replayed: false, credits: input.credits };
	const refreshed = await getCreditPoolSnapshot(db, {
		organizationId: input.organizationId,
		now: input.now,
		subject,
	});
	return {
		allowed: false,
		code:
			creditRefusalReason(refreshed, {
				now: input.now,
				credits: input.credits,
			}) ?? "monthly_credit_limit_reached",
	};
}
