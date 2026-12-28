/**
 * Per-tedi and per-member credit limits: threshold notices, subject usage
 * and monthly caps. Member top-ups live in `member-credit-top-ups.ts` and
 * usage resets in `credit-usage-resets.ts`.
 */

import type { CreditNoticeThreshold } from "@tedix/api-contract/utils/credit-pricing";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	billingAccounts,
	billingCreditCaps,
	billingCreditNotices,
	billingMemberCreditTopUps,
	billingCreditUsageTotals,
	billingPlanVersions,
} from "../../schema-pg/tables/billing";
import { organizationNoticeReached } from "./credit-notice-statements";

export interface CreditNoticeRow {
	threshold: CreditNoticeThreshold;
	reachedAt: string;
}

/**
 * The period's notices that its use still reaches: raising the pay-as-you-go
 * limit takes one back.
 */
export async function listCreditNotices(
	db: DbClient,
	input: { organizationId: string; periodStart: string },
): Promise<CreditNoticeRow[]> {
	const rows = await db
		.select({
			threshold: billingCreditNotices.threshold,
			reachedAt: billingCreditNotices.reachedAt,
		})
		.from(billingCreditNotices)
		.innerJoin(
			billingCreditUsageTotals,
			and(
				eq(
					billingCreditUsageTotals.organizationId,
					billingCreditNotices.organizationId,
				),
				eq(
					billingCreditUsageTotals.periodStart,
					billingCreditNotices.periodStart,
				),
				eq(billingCreditUsageTotals.subjectKind, "organization"),
				eq(billingCreditUsageTotals.subjectKey, "organization"),
			),
		)
		.innerJoin(
			billingAccounts,
			eq(billingAccounts.organizationId, billingCreditNotices.organizationId),
		)
		.innerJoin(
			billingPlanVersions,
			eq(billingPlanVersions.id, billingAccounts.planVersionId),
		)
		.where(
			and(
				eq(billingCreditNotices.organizationId, input.organizationId),
				eq(billingCreditNotices.periodStart, input.periodStart),
				organizationNoticeReached(
					billingCreditNotices.threshold,
					billingCreditUsageTotals,
					billingAccounts,
					billingPlanVersions,
				),
			),
		)
		.orderBy(asc(billingCreditNotices.threshold));
	return rows.map((row) => ({
		threshold: row.threshold as CreditNoticeThreshold,
		reachedAt: row.reachedAt,
	}));
}

export interface CreditSubjectUsageRow {
	subjectKey: string;
	usedCredits: number;
	monthlyCapCredits: number | null;
	/** Member cap rows fall back to the account default; false for tedis. */
	usesDefaultCap: boolean;
	/** Admin-granted extra credits this period; members only. */
	topUpCredits: number;
}

/** Per-tedi or per-member use this period together with any caps. */
export async function listCreditSubjectUsage(
	db: DbClient,
	input: {
		organizationId: string;
		periodStart: string;
		subjectKind: "tedi" | "member";
	},
): Promise<CreditSubjectUsageRow[]> {
	const [totals, caps] = await db.batch([
		db
			.select({
				subjectKey: billingCreditUsageTotals.subjectKey,
				used: sql<number>`${billingCreditUsageTotals.aiCredits} + ${billingCreditUsageTotals.codeRunCredits} + ${billingCreditUsageTotals.serviceCredits}`,
			})
			.from(billingCreditUsageTotals)
			.where(
				and(
					eq(billingCreditUsageTotals.organizationId, input.organizationId),
					eq(billingCreditUsageTotals.periodStart, input.periodStart),
					eq(billingCreditUsageTotals.subjectKind, input.subjectKind),
				),
			),
		db
			.select({
				subjectKey: billingCreditCaps.subjectKey,
				cap: billingCreditCaps.monthlyCapCredits,
			})
			.from(billingCreditCaps)
			.where(
				and(
					eq(billingCreditCaps.organizationId, input.organizationId),
					eq(billingCreditCaps.subjectKind, input.subjectKind),
				),
			),
	]);
	let defaultCap: number | null = null;
	const topUps = new Map<string, number>();
	if (input.subjectKind === "member") {
		const [accountRows, topUpRows] = await db.batch([
			db
				.select({ defaultCap: billingAccounts.defaultMemberCapCredits })
				.from(billingAccounts)
				.where(eq(billingAccounts.organizationId, input.organizationId)),
			db
				.select({
					userId: billingMemberCreditTopUps.userId,
					topUps: sql<number>`SUM(${billingMemberCreditTopUps.credits})`,
				})
				.from(billingMemberCreditTopUps)
				.where(
					and(
						eq(billingMemberCreditTopUps.organizationId, input.organizationId),
						eq(billingMemberCreditTopUps.periodStart, input.periodStart),
					),
				)
				.groupBy(billingMemberCreditTopUps.userId),
		]);
		defaultCap = accountRows[0]?.defaultCap ?? null;
		for (const row of topUpRows) topUps.set(row.userId, Number(row.topUps));
	}
	const rows = new Map<string, CreditSubjectUsageRow>();
	const rowFor = (subjectKey: string): CreditSubjectUsageRow => ({
		subjectKey,
		usedCredits: 0,
		monthlyCapCredits: null,
		usesDefaultCap: false,
		topUpCredits: topUps.get(subjectKey) ?? 0,
	});
	for (const total of totals)
		rows.set(total.subjectKey, {
			...rowFor(total.subjectKey),
			usedCredits: Number(total.used),
		});
	for (const cap of caps) {
		const row = rows.get(cap.subjectKey) ?? rowFor(cap.subjectKey);
		row.monthlyCapCredits = cap.cap;
		rows.set(cap.subjectKey, row);
	}
	// A member with top-ups and no other activity still has an effective cap.
	for (const [userId] of topUps)
		if (!rows.has(userId)) rows.set(userId, rowFor(userId));
	if (input.subjectKind === "member" && defaultCap !== null)
		for (const row of rows.values())
			if (row.monthlyCapCredits === null) {
				row.monthlyCapCredits = defaultCap;
				row.usesDefaultCap = true;
			}
	return [...rows.values()];
}

/** Credits one tedi or member used this period, from the running totals. */
export async function getCreditSubjectUsedCredits(
	db: DbClient,
	input: {
		organizationId: string;
		periodStart: string;
		subjectKind: "tedi" | "member";
		subjectKey: string;
	},
): Promise<number> {
	const totals = billingCreditUsageTotals;
	const [row] = await db
		.select({
			used: sql<number>`${totals.aiCredits} + ${totals.codeRunCredits} + ${totals.serviceCredits}`,
		})
		.from(totals)
		.where(
			and(
				eq(totals.organizationId, input.organizationId),
				eq(totals.periodStart, input.periodStart),
				eq(totals.subjectKind, input.subjectKind),
				eq(totals.subjectKey, input.subjectKey),
			),
		)
		.limit(1);
	return Number(row?.used ?? 0);
}

export interface SetCreditCapsInput {
	organizationId: string;
	caps: Array<{
		subjectKind: "tedi" | "member";
		subjectKey: string;
		monthlyCapCredits: number | null;
	}>;
	/**
	 * Default member cap for members without an explicit cap row. Undefined
	 * leaves the current value; null clears it.
	 */
	defaultMemberCapCredits?: number | null;
	updatedBy: string;
	now: string;
}

/**
 * Set or clear tedi and member caps in one batch. A cap only narrows what a
 * tedi or member may draw from the pool; it never adds credits.
 */
export async function setCreditCaps(
	db: DbClient,
	input: SetCreditCapsInput,
): Promise<void> {
	const defaultCapStatements =
		input.defaultMemberCapCredits === undefined
			? []
			: (() => {
					if (
						input.defaultMemberCapCredits !== null &&
						(!Number.isSafeInteger(input.defaultMemberCapCredits) ||
							input.defaultMemberCapCredits < 0)
					)
						throw new Error(
							"Monthly credit caps must be non-negative integers",
						);

					return [
						db
							.update(billingAccounts)
							.set({
								defaultMemberCapCredits: input.defaultMemberCapCredits,
								updatedAt: input.now,
							})
							.where(eq(billingAccounts.organizationId, input.organizationId)),
					];
				})();
	const statements = [
		...defaultCapStatements,
		...input.caps.map((cap) => {
			if (cap.monthlyCapCredits === null)
				return db
					.delete(billingCreditCaps)
					.where(
						and(
							eq(billingCreditCaps.organizationId, input.organizationId),
							eq(billingCreditCaps.subjectKind, cap.subjectKind),
							eq(billingCreditCaps.subjectKey, cap.subjectKey),
						),
					);
			if (
				!Number.isSafeInteger(cap.monthlyCapCredits) ||
				cap.monthlyCapCredits < 0
			)
				throw new Error("Monthly credit caps must be non-negative integers");
			return db
				.insert(billingCreditCaps)
				.values({
					organizationId: input.organizationId,
					subjectKind: cap.subjectKind,
					subjectKey: cap.subjectKey,
					monthlyCapCredits: cap.monthlyCapCredits,
					updatedBy: input.updatedBy,
					createdAt: input.now,
					updatedAt: input.now,
				})
				.onConflictDoUpdate({
					target: [
						billingCreditCaps.organizationId,
						billingCreditCaps.subjectKind,
						billingCreditCaps.subjectKey,
					],
					set: {
						monthlyCapCredits: cap.monthlyCapCredits,
						updatedBy: input.updatedBy,
						updatedAt: input.now,
					},
				});
		}),
	];
	const [first, ...rest] = statements;
	if (first) await db.batch([first, ...rest]);
}
