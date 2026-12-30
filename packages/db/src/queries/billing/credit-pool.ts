/**
 * The organization credit pool: one monthly pool per organization and billing
 * period, shared by AI use, tool runs and service operations.
 *
 * Capacity = included credits left this period (plan value or operator
 * override) + unexpired top-up credits + pay-as-you-go room when an admin
 * opted in, minus credits held by in-flight reservations. Optional per-tedi
 * and per-member monthly caps narrow it further.
 *
 * Consumption is recorded once per settled call in billing_credit_consumptions,
 * split into included, top-up (soonest-expiring first) and pay-as-you-go
 * parts, and added to the period totals that admission reads.
 */

import type { CreditFxRate } from "@tedix/api-contract/schemas/billing";
import type { CreditLimitFacts } from "@tedix/api-contract/schemas/runtime-entitlements";
import { CREDIT_VALUE_EUR_MICROS } from "@tedix/api-contract/utils/credit-pricing";
import {
	type AnyColumn,
	and,
	eq,
	type SQL,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import type {
	BillingAccount,
	BillingAccountStatus,
	BillingPlanKey,
} from "../../schema/billing";
import {
	billingAccounts,
	billingPlanVersions,
	billingCreditCaps,
	billingMemberCreditTopUps,
	billingCreditTopUps,
	billingCreditUsageTotals,
	billingServiceCreditReservations,
	billingUsageReservations,
} from "../../schema-pg/tables/billing";
import { billingAccessEndsAtSql, includedCreditsSql } from "./access-cutoff";
import { liveAtSql } from "./usage-window";

export type CreditRefusalCode =
	| "billing_not_configured"
	| "subscription_inactive"
	| "billing_period_inactive"
	| "monthly_credit_limit_reached"
	| "tedi_monthly_credit_cap_reached"
	| "member_monthly_credit_cap_reached";

export interface CreditSubject {
	tediId?: string | null;
	userId?: string | null;
}

export function usageResetCutoffQuery(
	db: DbClient,
	input: { organizationId: string; periodStart: string },
) {
	const totals = billingCreditUsageTotals;
	return db
		.select({ cutoff: totals.usageResetThroughMs })
		.from(totals)
		.where(
			and(
				eq(totals.organizationId, input.organizationId),
				eq(totals.periodStart, input.periodStart),
				eq(totals.subjectKind, "organization"),
				eq(totals.subjectKey, "organization"),
			),
		);
}

type Ref = SQLWrapper | AnyColumn;

const account = alias(billingAccounts, "account");
const plan = alias(billingPlanVersions, "plan");
const orgTotal = alias(billingCreditUsageTotals, "organization_total");
const usedTotal = alias(billingCreditUsageTotals, "used_total");
const topUp = alias(billingCreditTopUps, "top_up");
const heldAi = alias(billingUsageReservations, "held_ai");
const heldService = alias(billingServiceCreditReservations, "held_service");
const tediCap = alias(billingCreditCaps, "tedi_cap");
const memberCap = alias(billingCreditCaps, "member_cap");
const memberTopUp = alias(billingMemberCreditTopUps, "member_top_up");

/**
 * Credits held by live reservations of one organization and period: AI and
 * service reservations, optionally narrowed to one tedi or member.
 */
function heldCredits(
	db: DbClient,
	ref: { organizationId: Ref; periodStart: Ref; periodEnd: Ref },
	now: string,
	filter?: { kind: "tedi" | "member"; value: string | null },
): SQL {
	const ai = db
		.select({ total: sql`SUM(${heldAi.credits})` })
		.from(heldAi)
		.where(
			and(
				sql`${heldAi.organizationId} = ${ref.organizationId}`,
				eq(heldAi.status, "reserved"),
				liveAtSql(heldAi.expiresAt, now),
				sql`${heldAi.periodStart} = ${ref.periodStart}`,
				sql`${heldAi.periodEnd} = ${ref.periodEnd}`,
				filter?.kind === "tedi"
					? sql`${heldAi.tediId} = ${filter.value}`
					: filter?.kind === "member"
						? sql`${heldAi.userId} = ${filter.value}`
						: undefined,
			),
		);
	const service = db
		.select({ total: sql`SUM(${heldService.creditsReserved})` })
		.from(heldService)
		.where(
			and(
				sql`${heldService.organizationId} = ${ref.organizationId}`,
				eq(heldService.status, "reserved"),
				liveAtSql(heldService.expiresAt, now),
				sql`${heldService.periodStart} = ${ref.periodStart}`,
				sql`${heldService.periodEnd} = ${ref.periodEnd}`,
				filter?.kind === "tedi"
					? sql`${heldService.tediId} = ${filter.value}`
					: filter?.kind === "member"
						? sql`${heldService.userId} = ${filter.value}`
						: undefined,
			),
		);
	return sql`(COALESCE((${ai}), 0) + COALESCE((${service}), 0))`;
}

/** Credits a tedi or member used this period, from the running totals. */
function subjectUsed(
	db: DbClient,
	ref: { organizationId: Ref; periodStart: Ref },
	kind: "tedi" | "member",
	key: string | null,
): SQL {
	const total = db
		.select({
			used: sql`${usedTotal.aiCredits} + ${usedTotal.codeRunCredits} + ${usedTotal.serviceCredits}`,
		})
		.from(usedTotal)
		.where(
			and(
				sql`${usedTotal.organizationId} = ${ref.organizationId}`,
				sql`${usedTotal.periodStart} = ${ref.periodStart}`,
				eq(usedTotal.subjectKind, kind),
				sql`${usedTotal.subjectKey} = ${key}`,
			),
		);
	return sql`COALESCE((${total}), 0)`;
}

/** One row per organization: account state, remaining capacity and caps. */
export function buildCreditPoolSelect(
	db: DbClient,
	input: { organizationId: string; now: string; subject?: CreditSubject },
) {
	const tediId = input.subject?.tediId ?? null;
	const userId = input.subject?.userId ?? null;
	const topUpRemaining = db
		.select({
			remaining: sql`SUM(${topUp.credits} - ${topUp.consumedCredits})`,
		})
		.from(topUp)
		.where(
			and(
				eq(topUp.organizationId, account.organizationId),
				sql`${topUp.consumedCredits} < ${topUp.credits}`,
				liveAtSql(topUp.expiresAt, input.now),
			),
		);
	const cap = (
		table: typeof tediCap | typeof memberCap,
		kind: "tedi" | "member",
		key: string | null,
	) =>
		db
			.select({ cap: table.monthlyCapCredits })
			.from(table)
			.where(
				and(
					eq(table.organizationId, account.organizationId),
					eq(table.subjectKind, kind),
					sql`${table.subjectKey} = ${key}`,
				),
			);
	/** The member's own cap row or, without one, the account's default member cap. */
	const memberBaseCap = sql<
		number | null
	>`COALESCE((${cap(memberCap, "member", userId)}), ${account.defaultMemberCapCredits})`;
	/** Admin-granted extra credits for this member in the current period. */
	const memberTopUpCredits = db
		.select({ total: sql`SUM(${memberTopUp.credits})` })
		.from(memberTopUp)
		.where(
			and(
				eq(memberTopUp.organizationId, account.organizationId),
				eq(memberTopUp.periodStart, account.periodStart),
				sql`${memberTopUp.userId} = ${userId}`,
			),
		);
	return db
		.select({
			organizationId: sql<string>`${account.organizationId}`.as(
				"organization_id",
			),
			planVersionId: sql<string>`${account.planVersionId}`.as(
				"plan_version_id",
			),
			planKey: sql<BillingPlanKey>`${plan.planKey}`.as("plan_key"),
			planName: sql<string>`${plan.name}`.as("plan_name"),
			planPriceMicros: sql<number>`${plan.monthlyPriceMicros}`.as(
				"plan_price_micros",
			),
			creditFx: sql<unknown>`${plan.creditFx}`.as("credit_fx"),
			status: sql<BillingAccountStatus>`${account.status}`.as("status"),
			billingMode: sql<
				BillingAccount["billingMode"]
			>`${account.billingMode}`.as("billing_mode"),
			stripeEnvironment: sql<
				"test" | "live" | null
			>`${account.stripeEnvironment}`.as("stripe_environment"),
			stripeCustomerId: sql<string | null>`${account.stripeCustomerId}`.as(
				"stripe_customer_id",
			),
			stripeSubscriptionId: sql<
				string | null
			>`${account.stripeSubscriptionId}`.as("stripe_subscription_id"),
			periodStart: sql<string>`${account.periodStart}`.as("period_start"),
			periodEnd: sql<string>`${account.periodEnd}`.as("period_end"),
			usageResetThroughMs: sql<
				number | null
			>`${orgTotal.usageResetThroughMs}`.as("usage_reset_through_ms"),
			accessEndsAt: sql<string | null>`${billingAccessEndsAtSql(account)}`.as(
				"access_ends_at",
			),
			planIncludedCredits: sql<number>`${plan.includedMonthlyCredits}`.as(
				"plan_included_credits",
			),
			includedCreditsOverride: sql<
				number | null
			>`${account.includedCreditsOverride}`.as("included_credits_override"),
			defaultMemberCapCredits: sql<
				number | null
			>`${account.defaultMemberCapCredits}`.as("default_member_cap_credits"),
			includedCredits: includedCreditsSql(account, plan).as("included_credits"),
			includedUsed: sql<number>`COALESCE(${orgTotal.includedCredits}, 0)`.as(
				"included_used",
			),
			topUpUsed: sql<number>`COALESCE(${orgTotal.topUpCredits}, 0)`.as(
				"top_up_used",
			),
			paygUsed: sql<number>`COALESCE(${orgTotal.paygCredits}, 0)`.as(
				"payg_used",
			),
			paygChargeMicros:
				sql<number>`COALESCE(${orgTotal.paygChargeMicros}, 0)`.as(
					"payg_charge_micros",
				),
			aiCredits: sql<number>`COALESCE(${orgTotal.aiCredits}, 0)`.as(
				"ai_credits",
			),
			codeRunCredits: sql<number>`COALESCE(${orgTotal.codeRunCredits}, 0)`.as(
				"code_run_credits",
			),
			serviceCredits: sql<number>`COALESCE(${orgTotal.serviceCredits}, 0)`.as(
				"service_credits",
			),
			paygEnabled:
				sql<boolean>`(${plan.allowOverage} AND ${account.overageEnabled} AND ${account.hardSpendLimitMicros} IS NOT NULL)`.as(
					"payg_enabled",
				),
			paygOptedIn: sql<number>`${account.overageEnabled}`.as("payg_opted_in"),
			paygAllowed: sql<number>`${plan.allowOverage}`.as("payg_allowed"),
			paygCapMicros: sql<number | null>`${account.hardSpendLimitMicros}`.as(
				"payg_cap_micros",
			),
			topUpRemaining: sql<number>`COALESCE((${topUpRemaining}), 0)`.as(
				"top_up_remaining",
			),
			heldCredits: sql<number>`${heldCredits(
				db,
				{
					organizationId: account.organizationId,
					periodStart: account.periodStart,
					periodEnd: account.periodEnd,
				},
				input.now,
			)}`.as("held_credits"),
			tediCap: sql<number | null>`(${cap(tediCap, "tedi", tediId)})`.as(
				"tedi_cap",
			),
			// userId is known here; a bare `$n IS NULL` has no type on Postgres
			// ("could not determine data type of parameter").
			memberCap: (userId === null
				? sql<number | null>`CAST(NULL AS bigint)`
				: sql<number | null>`CASE WHEN ${memberBaseCap} IS NULL
					THEN NULL
					ELSE ${memberBaseCap} + COALESCE((${memberTopUpCredits}), 0) END`
			).as("member_cap"),
		})
		.from(account)
		.innerJoin(plan, eq(plan.id, account.planVersionId))
		.leftJoin(
			orgTotal,
			and(
				eq(orgTotal.organizationId, account.organizationId),
				eq(orgTotal.periodStart, account.periodStart),
				eq(orgTotal.subjectKind, "organization"),
				eq(orgTotal.subjectKey, "organization"),
			),
		)
		.where(eq(account.organizationId, input.organizationId));
}

export type CreditPoolCte = ReturnType<typeof creditPoolCte>;
export function creditPoolCte(
	db: DbClient,
	input: { organizationId: string; now: string; subject?: CreditSubject },
) {
	return db.$with("pool").as(buildCreditPoolSelect(db, input));
}

/**
 * Over `pool`: available credits and, only where a cap exists, the tedi's
 * and member's use including their live holds.
 */
export function buildCreditCapacitySelect(
	db: DbClient,
	pool: CreditPoolCte,
	input: { now: string; subject?: CreditSubject },
) {
	const tediId = input.subject?.tediId ?? null;
	const userId = input.subject?.userId ?? null;
	const ref = {
		organizationId: pool.organizationId,
		periodStart: pool.periodStart,
		periodEnd: pool.periodEnd,
	};
	return db
		.select({
			organizationId: pool.organizationId,
			planVersionId: pool.planVersionId,
			planKey: pool.planKey,
			planName: pool.planName,
			planPriceMicros: pool.planPriceMicros,
			creditFx: pool.creditFx,
			status: pool.status,
			billingMode: pool.billingMode,
			stripeEnvironment: pool.stripeEnvironment,
			stripeCustomerId: pool.stripeCustomerId,
			stripeSubscriptionId: pool.stripeSubscriptionId,
			periodStart: pool.periodStart,
			periodEnd: pool.periodEnd,
			usageResetThroughMs: pool.usageResetThroughMs,
			accessEndsAt: pool.accessEndsAt,
			planIncludedCredits: pool.planIncludedCredits,
			includedCreditsOverride: pool.includedCreditsOverride,
			defaultMemberCapCredits: pool.defaultMemberCapCredits,
			includedCredits: pool.includedCredits,
			includedUsed: pool.includedUsed,
			topUpUsed: pool.topUpUsed,
			paygUsed: pool.paygUsed,
			paygChargeMicros: pool.paygChargeMicros,
			aiCredits: pool.aiCredits,
			codeRunCredits: pool.codeRunCredits,
			serviceCredits: pool.serviceCredits,
			paygEnabled: pool.paygEnabled,
			paygOptedIn: pool.paygOptedIn,
			paygAllowed: pool.paygAllowed,
			paygCapMicros: pool.paygCapMicros,
			topUpRemaining: pool.topUpRemaining,
			heldCredits: pool.heldCredits,
			tediCap: pool.tediCap,
			memberCap: pool.memberCap,
			availableCredits:
				sql<number>`GREATEST(${pool.includedCredits} - ${pool.includedUsed}, 0)
				+ ${pool.topUpRemaining}
				+ CASE WHEN ${pool.paygEnabled}
					THEN GREATEST(CAST((${pool.paygCapMicros} - ${pool.paygChargeMicros}) / ${CREDIT_VALUE_EUR_MICROS} AS BIGINT), 0)
					ELSE 0 END
				- ${pool.heldCredits}`.as("available_credits"),
			tediUsed: sql<number>`CASE WHEN ${pool.tediCap} IS NULL THEN 0 ELSE
				${subjectUsed(db, ref, "tedi", tediId)}
				+ ${heldCredits(db, ref, input.now, { kind: "tedi", value: tediId })}
			END`.as("tedi_used"),
			memberUsed: sql<number>`CASE WHEN ${pool.memberCap} IS NULL THEN 0 ELSE
				${subjectUsed(db, ref, "member", userId)}
				+ ${heldCredits(db, ref, input.now, { kind: "member", value: userId })}
			END`.as("member_used"),
		})
		.from(pool);
}

export type CreditCapacityCte = ReturnType<typeof creditCapacityCte>;
export function creditCapacityCte(
	db: DbClient,
	pool: CreditPoolCte,
	input: { now: string; subject?: CreditSubject },
) {
	return db.$with("capacity").as(buildCreditCapacitySelect(db, pool, input));
}

/** Predicate over `capacity` admitting `credits` more credits now. */
export function creditAdmissionPredicate(
	capacity: Pick<
		CreditCapacityCte,
		| "status"
		| "periodStart"
		| "periodEnd"
		| "accessEndsAt"
		| "availableCredits"
		| "tediCap"
		| "tediUsed"
		| "memberCap"
		| "memberUsed"
	>,
	input: { now: string; credits: number | SQL | SQLWrapper },
): SQL {
	return sql`${capacity.status} IN ('trial', 'active')
		AND ${input.now} >= ${capacity.periodStart}
		AND ${input.now} < ${capacity.periodEnd}
		AND (${capacity.accessEndsAt} IS NULL OR ${input.now} < ${capacity.accessEndsAt})
		AND ${capacity.availableCredits} >= ${input.credits}
		AND (${capacity.tediCap} IS NULL OR ${capacity.tediUsed} + ${input.credits} <= ${capacity.tediCap})
		AND (${capacity.memberCap} IS NULL OR ${capacity.memberUsed} + ${input.credits} <= ${capacity.memberCap})`;
}

export interface CreditPoolSnapshot {
	organizationId: string;
	planVersionId: string;
	planKey: BillingPlanKey;
	planName: string;
	planPriceMicros: number;
	status: BillingAccountStatus;
	billingMode: BillingAccount["billingMode"];
	stripeEnvironment: "test" | "live" | null;
	stripeCustomerId: string | null;
	stripeSubscriptionId: string | null;
	periodStart: string;
	periodEnd: string;
	usageResetThroughMs: number | null;
	/** When a scheduled cancellation ends paid access; null without one. */
	accessEndsAt: string | null;
	planIncludedCredits: number;
	includedCreditsOverride: number | null;
	/** Default monthly member cap; null leaves uncapped members uncapped. */
	defaultMemberCapCredits: number | null;
	includedCredits: number;
	usedCredits: number;
	includedUsedCredits: number;
	remainingIncludedCredits: number;
	topUpUsedCredits: number;
	topUpCredits: number;
	breakdown: { ai: number; toolRuns: number; services: number };
	heldCredits: number;
	availableCredits: number;
	payAsYouGo: {
		allowed: boolean;
		enabled: boolean;
		monthlyCapMicros: number | null;
		spentMicros: number;
		usedCredits: number;
	};
	/** ECB rate pinned on the current plan; null leaves AI use unpriced. */
	creditFx: CreditFxRate | null;
	tediCap: number | null;
	tediUsedCredits: number;
	memberCap: number | null;
	memberUsedCredits: number;
}

type CapacityRow = Awaited<
	ReturnType<typeof buildCreditCapacitySelect>
>[number];

function snapshotFromRow(row: CapacityRow): CreditPoolSnapshot {
	const n = (value: unknown) => Number(value ?? 0);
	const nullable = (value: unknown) =>
		value === null || value === undefined ? null : Number(value);
	const ai = n(row.aiCredits);
	const toolRuns = n(row.codeRunCredits);
	const services = n(row.serviceCredits);
	const includedCredits = n(row.includedCredits);
	const includedUsed = n(row.includedUsed);
	return {
		organizationId: String(row.organizationId),
		planVersionId: String(row.planVersionId),
		planKey: row.planKey,
		planName: String(row.planName),
		planPriceMicros: n(row.planPriceMicros),
		status: row.status,
		billingMode: row.billingMode,
		stripeEnvironment: row.stripeEnvironment ?? null,
		stripeCustomerId: row.stripeCustomerId ?? null,
		stripeSubscriptionId: row.stripeSubscriptionId ?? null,
		periodStart: String(row.periodStart),
		periodEnd: String(row.periodEnd),
		usageResetThroughMs: nullable(row.usageResetThroughMs),
		accessEndsAt: row.accessEndsAt ?? null,
		planIncludedCredits: n(row.planIncludedCredits),
		includedCreditsOverride: nullable(row.includedCreditsOverride),
		defaultMemberCapCredits: nullable(row.defaultMemberCapCredits),
		includedCredits,
		usedCredits: ai + toolRuns + services,
		includedUsedCredits: includedUsed,
		remainingIncludedCredits: Math.max(includedCredits - includedUsed, 0),
		topUpUsedCredits: n(row.topUpUsed),
		topUpCredits: n(row.topUpRemaining),
		breakdown: { ai, toolRuns, services },
		heldCredits: n(row.heldCredits),
		availableCredits: Math.max(n(row.availableCredits), 0),
		payAsYouGo: {
			allowed: Boolean(n(row.paygAllowed)),
			enabled: Boolean(n(row.paygOptedIn)),
			monthlyCapMicros: nullable(row.paygCapMicros),
			spentMicros: n(row.paygChargeMicros),
			usedCredits: n(row.paygUsed),
		},
		creditFx: parseCreditFx(row.creditFx),
		tediCap: nullable(row.tediCap),
		tediUsedCredits: n(row.tediUsed),
		memberCap: nullable(row.memberCap),
		memberUsedCredits: n(row.memberUsed),
	};
}

/** The pool as one organization (and optionally one tedi or member) sees it now. */
export async function getCreditPoolSnapshot(
	db: DbClient,
	input: { organizationId: string; now: string; subject?: CreditSubject },
): Promise<CreditPoolSnapshot | null> {
	const pool = creditPoolCte(db, input);
	const capacity = creditCapacityCte(db, pool, input);
	const [row] = await db.with(pool, capacity).select().from(capacity).limit(1);
	return row ? snapshotFromRow(row as CapacityRow) : null;
}

/** Whether the current period, cut short by a scheduled cancellation, covers `now`. */
export function creditPeriodIsOpen(
	snapshot: Pick<
		CreditPoolSnapshot,
		"periodStart" | "periodEnd" | "accessEndsAt"
	>,
	now: string,
): boolean {
	return (
		now >= snapshot.periodStart &&
		now < snapshot.periodEnd &&
		(!snapshot.accessEndsAt || now < snapshot.accessEndsAt)
	);
}

/** The monthly pay-as-you-go limit in EUR micros; null while it is off. */
function payAsYouGoLimitMicros({
	allowed,
	enabled,
	monthlyCapMicros,
}: CreditPoolSnapshot["payAsYouGo"]): number | null {
	return allowed && enabled ? monthlyCapMicros : null;
}

/** Credits not used yet, including any set aside for work in progress. */
export function unspentCredits(
	snapshot: Pick<
		CreditPoolSnapshot,
		"remainingIncludedCredits" | "topUpCredits" | "payAsYouGo"
	>,
): number {
	const limitMicros = payAsYouGoLimitMicros(snapshot.payAsYouGo);
	return (
		snapshot.remainingIncludedCredits +
		snapshot.topUpCredits +
		(limitMicros === null
			? 0
			: Math.max(
					Math.trunc(
						(limitMicros - snapshot.payAsYouGo.spentMicros) /
							CREDIT_VALUE_EUR_MICROS,
					),
					0,
				))
	);
}

/** What a refusal tells the person about the limit that was reached. */
export function creditLimitFacts(
	snapshot: Pick<
		CreditPoolSnapshot,
		"periodEnd" | "status" | "includedCredits" | "payAsYouGo"
	>,
	leftCredits?: number,
): CreditLimitFacts {
	return {
		periodEnd: snapshot.periodEnd,
		status: snapshot.status,
		includedCredits: snapshot.includedCredits,
		payAsYouGoLimitMicros: payAsYouGoLimitMicros(snapshot.payAsYouGo),
		...(leftCredits === undefined
			? {}
			: { leftCredits: Math.max(leftCredits, 0) }),
	};
}

/** Why `credits` more credits cannot be admitted now, or null when they can. */
export function creditRefusalReason(
	snapshot: CreditPoolSnapshot | null,
	input: { now: string; credits: number },
): CreditRefusalCode | null {
	if (!snapshot) return "billing_not_configured";
	if (snapshot.status !== "trial" && snapshot.status !== "active")
		return "subscription_inactive";
	if (!creditPeriodIsOpen(snapshot, input.now))
		return "billing_period_inactive";
	if (snapshot.availableCredits < input.credits)
		return "monthly_credit_limit_reached";
	if (
		snapshot.tediCap !== null &&
		snapshot.tediUsedCredits + input.credits > snapshot.tediCap
	)
		return "tedi_monthly_credit_cap_reached";
	if (
		snapshot.memberCap !== null &&
		snapshot.memberUsedCredits + input.credits > snapshot.memberCap
	)
		return "member_monthly_credit_cap_reached";
	return null;
}

/** Parse a plan's pinned FX rate; null when it is missing or malformed. */
export function parseCreditFx(value: unknown): CreditFxRate | null {
	let raw = value;
	if (typeof value === "string") {
		try {
			raw = JSON.parse(value) as unknown;
		} catch {
			return null;
		}
	}
	if (!raw || typeof raw !== "object") return null;
	const fx = raw as Partial<CreditFxRate>;
	return typeof fx.microUsdPerEur === "number" &&
		Number.isSafeInteger(fx.microUsdPerEur) &&
		fx.microUsdPerEur > 0 &&
		typeof fx.source === "string" &&
		typeof fx.asOf === "string"
		? (fx as CreditFxRate)
		: null;
}
