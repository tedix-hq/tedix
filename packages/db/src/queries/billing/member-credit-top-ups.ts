/**
 * Member credit top-ups: an admin grants one member extra credits for the
 * rest of a billing period.
 */

import { auditWriteTable } from "../audit-delivery/tables";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { epochTimestamp, jsonParameter } from "../../core-store/dialect";
import { billingAccounts as schemaBillingAccounts } from "../../schema/billing";
import { billingMemberCreditTopUps as schemaBillingMemberCreditTopUps } from "../../schema/billing-credits";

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
