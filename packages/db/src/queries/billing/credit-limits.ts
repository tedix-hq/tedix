/**
 * Per-tedi and per-member credit limits: threshold notices, subject usage,
 * monthly caps, member top-ups and usage resets for one subject or the
 * whole organization.
 */

import { auditWriteTable, readAuditEventById } from "../audit-delivery";
import type { CreditNoticeThreshold } from "@tedix/api-contract/utils/credit-pricing";
import { and, asc, eq, exists, gt, inArray, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { epochTimestamp, jsonParameter } from "../../core-store/dialect";
import { billingAccounts as schemaBillingAccounts } from "../../schema/billing";
import {
	billingCreditCaps as schemaBillingCreditCaps,
	billingCreditNotices as schemaBillingCreditNotices,
	billingMemberCreditNotices as schemaBillingMemberCreditNotices,
	billingMemberCreditTopUps as schemaBillingMemberCreditTopUps,
	billingCreditUsageTotals as schemaBillingCreditUsageTotals,
	billingUsageResetGrants as schemaBillingUsageResetGrants,
} from "../../schema/billing-credits";

export interface CreditNoticeRow {
	threshold: CreditNoticeThreshold;
	reachedAt: string;
}

export async function listCreditNotices(
	db: DbClient,
	input: { organizationId: string; periodStart: string },
): Promise<CreditNoticeRow[]> {
	const billingCreditNotices = coreTable(db, schemaBillingCreditNotices);
	const rows = await db
		.select({
			threshold: billingCreditNotices.threshold,
			reachedAt: billingCreditNotices.reachedAt,
		})
		.from(billingCreditNotices)
		.where(
			and(
				eq(billingCreditNotices.organizationId, input.organizationId),
				eq(billingCreditNotices.periodStart, input.periodStart),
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
	const billingCreditUsageTotals = coreTable(
		db,
		schemaBillingCreditUsageTotals,
	);
	const billingCreditCaps = coreTable(db, schemaBillingCreditCaps);
	const billingMemberCreditTopUps = coreTable(
		db,
		schemaBillingMemberCreditTopUps,
	);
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
		const billingAccounts = coreTable(db, schemaBillingAccounts);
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
	const totals = coreTable(db, schemaBillingCreditUsageTotals);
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
	const billingCreditCaps = coreTable(db, schemaBillingCreditCaps);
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
					const billingAccounts = coreTable(db, schemaBillingAccounts);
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

export interface MemberCreditTopUpRow {
	id: string;
	organizationId: string;
	periodStart: string;
	userId: string;
	credits: number;
	grantedBy: string;
	reason: string | null;
	createdAt: string;
}

/**
 * Idempotently grant one member extra credits for the rest of a billing
 * period. The row and an audit event land in one batch; the audit insert
 * reads the new row, so an idempotent replay does not re-audit.
 */
export async function grantMemberCreditTopUp(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		periodStart: string;
		userId: string;
		credits: number;
		grantedBy: string;
		reason?: string | null;
		idempotencyKey: string;
		now: string;
	},
): Promise<MemberCreditTopUpRow> {
	if (!Number.isSafeInteger(input.credits) || input.credits <= 0)
		throw new Error("Member top-up credits must be a positive integer");
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	const billingMemberCreditTopUps = coreTable(
		db,
		schemaBillingMemberCreditTopUps,
	);
	const auditEvents = auditWriteTable(db);
	const auditId = `billing-member-top-up:${input.id}`;
	const metadata = {
		memberUserId: input.userId,
		credits: input.credits,
		periodStart: input.periodStart,
		reason: input.reason ?? null,
	};
	await db.batch([
		db
			.insert(billingMemberCreditTopUps)
			.select(
				db
					.select({
						id: sql<string>`${input.id}`.as("id"),
						organizationId: billingAccounts.organizationId,
						periodStart: sql<string>`${input.periodStart}`.as("period_start"),
						userId: sql<string>`${input.userId}`.as("user_id"),
						credits: sql<number>`${input.credits}`.as("credits"),
						grantedBy: sql<string>`${input.grantedBy}`.as("granted_by"),
						reason: sql<string | null>`${input.reason ?? null}`.as("reason"),
						idempotencyKey: sql<string>`${input.idempotencyKey}`.as(
							"idempotency_key",
						),
						createdAt: sql<string>`${input.now}`.as("created_at"),
					})
					.from(billingAccounts)
					.where(eq(billingAccounts.organizationId, input.organizationId)),
			)
			.onConflictDoNothing({
				target: billingMemberCreditTopUps.idempotencyKey,
			}),
		db
			.insert(auditEvents)
			.select(
				db
					.select({
						id: sql<string>`${auditId}`.as("id"),
						organizationId: billingMemberCreditTopUps.organizationId,
						actorId: sql<string>`${input.grantedBy}`.as("actor_id"),
						actorType: sql<string>`'user'`.as("actor_type"),
						action: sql<string>`'billing.member_credit_top_up'`.as("action"),
						resourceType: sql<string>`'billing_member_credit_top_up'`.as(
							"resource_type",
						),
						resourceId: sql<string>`${input.id}`.as("resource_id"),
						metadata: sql<string>`${jsonParameter(db, metadata)}`.as(
							"metadata",
						),
						ipAddress: sql<null>`NULL`.as("ip_address"),
						userAgent: sql<null>`NULL`.as("user_agent"),
						timestamp: sql<number>`${epochTimestamp(db, input.now)}`.as(
							"timestamp",
						),
					})
					.from(billingMemberCreditTopUps)
					.where(eq(billingMemberCreditTopUps.id, input.id)),
			)
			.onConflictDoNothing(),
	]);
	const [row] = await db
		.select()
		.from(billingMemberCreditTopUps)
		.where(eq(billingMemberCreditTopUps.idempotencyKey, input.idempotencyKey))
		.limit(1);
	if (!row || row.organizationId !== input.organizationId)
		throw new Error(
			"Member top-up grant failed or its key belongs to another organization",
		);
	return row;
}

/** A member's credit top-ups this period, oldest first. */
export async function listMemberCreditTopUps(
	db: DbClient,
	input: {
		organizationId: string;
		periodStart: string;
		userId?: string;
	},
): Promise<MemberCreditTopUpRow[]> {
	const billingMemberCreditTopUps = coreTable(
		db,
		schemaBillingMemberCreditTopUps,
	);
	return db
		.select()
		.from(billingMemberCreditTopUps)
		.where(
			and(
				eq(billingMemberCreditTopUps.organizationId, input.organizationId),
				eq(billingMemberCreditTopUps.periodStart, input.periodStart),
				input.userId
					? eq(billingMemberCreditTopUps.userId, input.userId)
					: undefined,
			),
		)
		.orderBy(asc(billingMemberCreditTopUps.createdAt));
}

export interface ResetCreditSubjectUsageInput {
	id: string;
	organizationId: string;
	/** The billing period the caller read; the reset lands only while it is current. */
	periodStart: string;
	subjectKind: "tedi" | "member";
	subjectKey: string;
	reason?: string | null;
	actor: { id: string; type: string };
	now: string;
}

/**
 * Reset one tedi's or member's usage for the current billing period, so its
 * monthly cap counts from zero again. Only the subject's running total is
 * cleared: the organization total, and so the pool's remaining credits, stay
 * as they are, and settled consumption rows are kept. The audit event and the
 * delete land in one batch, both only while `periodStart` is still current.
 */
export async function resetCreditSubjectUsage(
	db: DbClient,
	input: ResetCreditSubjectUsageInput,
): Promise<{ previousUsedCredits: number } | null> {
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	const totals = coreTable(db, schemaBillingCreditUsageTotals);
	const auditEvents = auditWriteTable(db);
	const subject = and(
		eq(totals.organizationId, input.organizationId),
		eq(totals.periodStart, input.periodStart),
		eq(totals.subjectKind, input.subjectKind),
		eq(totals.subjectKey, input.subjectKey),
	);
	const [current] = await db
		.select({
			ai: totals.aiCredits,
			codeRun: totals.codeRunCredits,
			service: totals.serviceCredits,
		})
		.from(totals)
		.where(subject)
		.limit(1);
	const previousUsedCredits = current
		? Number(current.ai) + Number(current.codeRun) + Number(current.service)
		: 0;
	const periodIsCurrent = and(
		eq(billingAccounts.organizationId, input.organizationId),
		eq(billingAccounts.periodStart, input.periodStart),
	);
	const stillCurrent = exists(
		db
			.select({ one: sql`1` })
			.from(billingAccounts)
			.where(periodIsCurrent),
	);
	const memberNotices = coreTable(db, schemaBillingMemberCreditNotices);
	const auditId = `billing-credit-usage-reset:${input.id}`;
	const metadata = {
		subjectKind: input.subjectKind,
		subjectKey: input.subjectKey,
		periodStart: input.periodStart,
		previousUsedCredits,
		reason: input.reason ?? null,
	};
	const clearMemberNotices =
		input.subjectKind === "member"
			? [
					// The member's 80% and 100% notices can fire again after the reset.
					db
						.delete(memberNotices)
						.where(
							and(
								eq(memberNotices.organizationId, input.organizationId),
								eq(memberNotices.periodStart, input.periodStart),
								eq(memberNotices.userId, input.subjectKey),
								stillCurrent,
							),
						),
				]
			: [];
	await db.batch([
		db
			.insert(auditEvents)
			.select(
				db
					.select({
						id: sql<string>`${auditId}`.as("id"),
						organizationId: billingAccounts.organizationId,
						actorId: sql<string>`${input.actor.id}`.as("actor_id"),
						actorType: sql<string>`${input.actor.type}`.as("actor_type"),
						action: sql<string>`'billing.credit_usage_reset'`.as("action"),
						resourceType:
							sql<string>`${`billing_${input.subjectKind}_usage`}`.as(
								"resource_type",
							),
						resourceId: sql<string>`${input.subjectKey}`.as("resource_id"),
						metadata: sql<string>`${jsonParameter(db, metadata)}`.as(
							"metadata",
						),
						ipAddress: sql<null>`NULL`.as("ip_address"),
						userAgent: sql<null>`NULL`.as("user_agent"),
						timestamp: sql<number>`${epochTimestamp(db, input.now)}`.as(
							"timestamp",
						),
					})
					.from(billingAccounts)
					.where(periodIsCurrent),
			)
			.onConflictDoNothing(),
		db.delete(totals).where(and(subject, stillCurrent)),
		...clearMemberNotices,
	]);
	const saved = await readAuditEventById(db, input.organizationId, auditId);
	if (!saved) return null;
	return { previousUsedCredits };
}

export interface ResetOrganizationCreditUsageInput {
	id: string;
	organizationId: string;
	/** The billing period the caller read; the reset lands only while it is current. */
	periodStart: string;
	reason?: string | null;
	actor: { id: string; type: string };
	now: string;
	/**
	 * Use the organization's oldest unused, unexpired usage reset grant. The
	 * reset lands only if that grant is claimed in the same batch.
	 */
	useGrant?: boolean;
}

export interface OrganizationCreditUsageReset {
	/** Plan credits the organization had used; they are available again. */
	includedCredits: number;
	/** Usage the organization total no longer shows, split like the meter. */
	breakdown: { ai: number; toolRuns: number; services: number };
	/** Purchased use that stays counted: top-ups already drawn and pay-as-you-go spend. */
	kept: { topUpCredits: number; paygCredits: number; paygChargeMicros: number };
	subjects: Array<{
		subjectKind: "tedi" | "member";
		subjectKey: string;
		usedCredits: number;
	}>;
}

/** Split `cut` across the meter totals in proportion, never below zero. */
function cutBreakdown(values: [number, number, number], cut: number) {
	const total = values[0] + values[1] + values[2];
	const amount = Math.min(Math.max(cut, 0), total);
	if (amount === 0) return [0, 0, 0] as [number, number, number];
	const cuts = values.map((value) => Math.floor((value * amount) / total)) as [
		number,
		number,
		number,
	];
	let rest = amount - cuts[0] - cuts[1] - cuts[2];
	for (let index = 0; index < cuts.length && rest > 0; index += 1) {
		const extra = Math.min(rest, values[index]! - cuts[index]!);
		cuts[index]! += extra;
		rest -= extra;
	}
	return cuts;
}

/**
 * Reset the whole organization's usage for the current billing period, so an
 * organization stopped at its monthly limit runs again. Every tedi and member
 * total is cleared, and the organization total gives back only the plan's
 * included credits it used: top-up balances live on the top-up rows and stay
 * drawn, and pay-as-you-go spend stays counted against its cap, so purchased
 * credits are never handed out twice. Counts are subtracted, not overwritten,
 * so a charge that lands meanwhile is kept. The audit event, the totals and
 * the period's notices change in one batch, only while `periodStart` is current.
 */
export async function resetOrganizationCreditUsage(
	db: DbClient,
	input: ResetOrganizationCreditUsageInput,
): Promise<OrganizationCreditUsageReset | null> {
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	const totals = coreTable(db, schemaBillingCreditUsageTotals);
	const notices = coreTable(db, schemaBillingCreditNotices);
	const memberNotices = coreTable(db, schemaBillingMemberCreditNotices);
	const auditEvents = auditWriteTable(db);
	const grants = coreTable(db, schemaBillingUsageResetGrants);
	const period = and(
		eq(totals.organizationId, input.organizationId),
		eq(totals.periodStart, input.periodStart),
	);
	const rows = await db
		.select({
			subjectKind: totals.subjectKind,
			subjectKey: totals.subjectKey,
			ai: totals.aiCredits,
			codeRun: totals.codeRunCredits,
			service: totals.serviceCredits,
			included: totals.includedCredits,
			topUp: totals.topUpCredits,
			payg: totals.paygCredits,
			paygCharge: totals.paygChargeMicros,
		})
		.from(totals)
		.where(period);
	const organization = rows.find((row) => row.subjectKind === "organization");
	const included = Number(organization?.included ?? 0);
	const [aiCut, codeRunCut, serviceCut] = cutBreakdown(
		[
			Number(organization?.ai ?? 0),
			Number(organization?.codeRun ?? 0),
			Number(organization?.service ?? 0),
		],
		included,
	);
	const cleared: OrganizationCreditUsageReset = {
		includedCredits: included,
		breakdown: { ai: aiCut, toolRuns: codeRunCut, services: serviceCut },
		kept: {
			topUpCredits: Number(organization?.topUp ?? 0),
			paygCredits: Number(organization?.payg ?? 0),
			paygChargeMicros: Number(organization?.paygCharge ?? 0),
		},
		subjects: rows.flatMap((row) =>
			row.subjectKind === "organization"
				? []
				: [
						{
							subjectKind: row.subjectKind,
							subjectKey: row.subjectKey,
							usedCredits:
								Number(row.ai) + Number(row.codeRun) + Number(row.service),
						},
					],
		),
	};
	const periodIsCurrent = and(
		eq(billingAccounts.organizationId, input.organizationId),
		eq(billingAccounts.periodStart, input.periodStart),
	);
	const periodStillCurrent = exists(
		db
			.select({ one: sql`1` })
			.from(billingAccounts)
			.where(periodIsCurrent),
	);
	const grantClaimed = exists(
		db
			.select({ one: sql`1` })
			.from(grants)
			.where(
				and(
					eq(grants.organizationId, input.organizationId),
					eq(grants.resetId, input.id),
				),
			),
	);
	const stillCurrent = input.useGrant
		? and(periodStillCurrent, grantClaimed)!
		: periodStillCurrent;
	const auditId = `billing-credit-usage-reset:${input.id}`;
	const metadata = {
		subjectKind: "organization",
		periodStart: input.periodStart,
		previousUsedCredits: aiCut + codeRunCut + serviceCut,
		cleared,
		reason: input.reason ?? null,
		usageResetGrant: input.useGrant === true,
	};
	const claimGrant = db
		.update(grants)
		.set({ usedAt: input.now, usedBy: input.actor.id, resetId: input.id })
		.where(
			and(
				// bound-params: a subquery, not a caller-supplied list.
				inArray(
					grants.id,
					db
						.select({ id: grants.id })
						.from(grants)
						.where(
							and(
								eq(grants.organizationId, input.organizationId),
								isNull(grants.usedAt),
								gt(grants.expiresAt, input.now),
							),
						)
						.orderBy(asc(grants.grantedAt), asc(grants.id))
						.limit(1),
				),
				isNull(grants.usedAt),
				periodStillCurrent,
			),
		);
	const reset = [
		db
			.insert(auditEvents)
			.select(
				db
					.select({
						id: sql<string>`${auditId}`.as("id"),
						organizationId: billingAccounts.organizationId,
						actorId: sql<string>`${input.actor.id}`.as("actor_id"),
						actorType: sql<string>`${input.actor.type}`.as("actor_type"),
						action: sql<string>`'billing.credit_usage_reset'`.as("action"),
						resourceType: sql<string>`'billing_organization_usage'`.as(
							"resource_type",
						),
						resourceId: sql<string>`${input.organizationId}`.as("resource_id"),
						metadata: sql<string>`${jsonParameter(db, metadata)}`.as(
							"metadata",
						),
						ipAddress: sql<null>`NULL`.as("ip_address"),
						userAgent: sql<null>`NULL`.as("user_agent"),
						timestamp: sql<number>`${epochTimestamp(db, input.now)}`.as(
							"timestamp",
						),
					})
					.from(billingAccounts)
					.where(
						input.useGrant
							? and(periodIsCurrent, grantClaimed)
							: periodIsCurrent,
					),
			)
			.onConflictDoNothing(),
		db
			.update(totals)
			.set({
				includedCredits: sql`${totals.includedCredits} - ${included}`,
				aiCredits: sql`${totals.aiCredits} - ${aiCut}`,
				codeRunCredits: sql`${totals.codeRunCredits} - ${codeRunCut}`,
				serviceCredits: sql`${totals.serviceCredits} - ${serviceCut}`,
				updatedAt: input.now,
			})
			.where(
				and(
					period,
					eq(totals.subjectKind, "organization"),
					eq(totals.subjectKey, "organization"),
					stillCurrent,
				),
			),
		db
			.delete(totals)
			.where(
				and(
					period,
					inArray(totals.subjectKind, ["tedi", "member"]),
					stillCurrent,
				),
			),
		// The 80% and 100% notices can fire again after the reset.
		db
			.delete(notices)
			.where(
				and(
					eq(notices.organizationId, input.organizationId),
					eq(notices.periodStart, input.periodStart),
					stillCurrent,
				),
			),
		db
			.delete(memberNotices)
			.where(
				and(
					eq(memberNotices.organizationId, input.organizationId),
					eq(memberNotices.periodStart, input.periodStart),
					stillCurrent,
				),
			),
	] as const;
	await (input.useGrant ? db.batch([claimGrant, ...reset]) : db.batch(reset));
	const saved = await readAuditEventById(db, input.organizationId, auditId);
	if (!saved) return null;
	return cleared;
}
