/**
 * Credit usage reset for one tedi or member within the current billing
 * period. The whole organization's reset lives in
 * `organization-credit-usage-resets.ts`.
 */

import { readAuditEventById } from "../audit-delivery/read";
import { auditWriteTable } from "../audit-delivery/tables";
import { and, eq, exists, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { epochTimestamp, jsonParameter } from "../../core-store/dialect";
import { billingAccounts as schemaBillingAccounts } from "../../schema/billing";
import {
	billingMemberCreditNotices as schemaBillingMemberCreditNotices,
	billingCreditUsageTotals as schemaBillingCreditUsageTotals,
} from "../../schema/billing-credits";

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
