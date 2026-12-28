/**
 * The batch statements that raise the organization and member 80%/100%
 * credit notices after one consumption is added to the period totals.
 */

import {
	CREDIT_NOTICE_THRESHOLDS,
	type CreditNoticeThreshold,
} from "@tedix/api-contract/utils/credit-pricing";
import {
	type AnyColumn,
	and,
	eq,
	exists,
	notExists,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import {
	billingAccounts,
	billingPlanVersions,
	billingCreditCaps,
	billingCreditConsumptions,
	billingCreditNotices,
	billingMemberCreditNotices,
	billingMemberCreditTopUps,
	billingCreditUsageTotals,
} from "../../schema-pg/tables/billing";
import { includedCreditsSql } from "./access-cutoff";

export interface CreditNoticeInput {
	/** The consumption row; no notice is raised unless it was recorded. */
	id: string;
	organizationId: string;
	periodStart: string;
	now: string;
}

type Columns<K extends string> = Record<K, AnyColumn>;

/** Whether the organization has monthly credits or a pay-as-you-go limit to measure. */
export function organizationNoticeMeasurable(
	account: Columns<
		| "status"
		| "includedCreditsOverride"
		| "overageEnabled"
		| "hardSpendLimitMicros"
	>,
	plan: Columns<"includedMonthlyCredits" | "allowOverage">,
): SQL<boolean> {
	return sql<boolean>`(${includedCreditsSql(account, plan)} > 0
		OR COALESCE(${plan.allowOverage} AND ${account.overageEnabled} AND ${account.hardSpendLimitMicros} > 0, FALSE))`;
}

/**
 * Whether the period's use reaches `threshold` percent of the organization's
 * monthly credits. A plan without included credits has no such amount: its
 * pay-as-you-go spend is measured against the monthly limit, and with
 * pay-as-you-go off no percentage is ever reached.
 */
export function organizationNoticeReached(
	threshold: number | AnyColumn,
	total: Columns<
		"aiCredits" | "codeRunCredits" | "serviceCredits" | "paygChargeMicros"
	>,
	account: Columns<
		| "status"
		| "includedCreditsOverride"
		| "overageEnabled"
		| "hardSpendLimitMicros"
	>,
	plan: Columns<"includedMonthlyCredits" | "allowOverage">,
): SQL<boolean> {
	const included = includedCreditsSql(account, plan);
	return sql<boolean>`CASE WHEN ${included} > 0
		THEN (${total.aiCredits} + ${total.codeRunCredits} + ${total.serviceCredits}) * 100
			>= ${threshold} * ${included}
		ELSE COALESCE(${plan.allowOverage} AND ${account.overageEnabled}
			AND ${account.hardSpendLimitMicros} > 0
			AND ${total.paygChargeMicros} * 100 >= ${threshold} * ${account.hardSpendLimitMicros}, FALSE)
		END`;
}

/**
 * Raise each organization and member notice whose threshold the period
 * totals now reach. Runs after the totals statements in the same batch.
 */
export function buildCreditNoticeStatements(
	db: DbClient,
	input: CreditNoticeInput,
) {
	const total = alias(billingCreditUsageTotals, "notice_total");
	const noticeAccount = alias(billingAccounts, "notice_account");
	const noticePlan = alias(billingPlanVersions, "notice_plan");
	const priorNotice = db
		.select({ one: sql`1` })
		.from(billingCreditNotices)
		.where(
			and(
				eq(billingCreditNotices.organizationId, input.organizationId),
				eq(billingCreditNotices.periodStart, input.periodStart),
			),
		);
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
							or(
								sql`${includedCreditsSql(noticeAccount, noticePlan)} > 0`,
								notExists(priorNotice),
							),
							organizationNoticeReached(
								threshold,
								total,
								noticeAccount,
								noticePlan,
							),
						),
					),
			)
			.onConflictDoNothing();

	const memberNoticeTotal = alias(
		billingCreditUsageTotals,
		"member_notice_total",
	);
	const memberNoticeCap = alias(billingCreditCaps, "member_notice_cap");
	const memberNoticeTopUp = alias(
		billingMemberCreditTopUps,
		"member_notice_top_up",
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

	return [
		// With no included credits, send only the first warning. If a single
		// charge crosses both thresholds, report the exhausted limit.
		raiseNotice(CREDIT_NOTICE_THRESHOLDS[1]),
		raiseNotice(CREDIT_NOTICE_THRESHOLDS[0]),
		raiseMemberNotice(CREDIT_NOTICE_THRESHOLDS[0]),
		raiseMemberNotice(CREDIT_NOTICE_THRESHOLDS[1]),
	] as const;
}
