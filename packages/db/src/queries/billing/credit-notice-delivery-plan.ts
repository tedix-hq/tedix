/**
 * Turn new credit notices into delivery outbox rows: one per recipient and
 * channel (Deck card, email), written with the notices' planned stamps in one
 * batch. Rows have deterministic ids, so planning again queues nothing new.
 */

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { batchNonEmpty, chunkForBoundParams } from "../../utils/batch";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import { billingAccounts as schemaBillingAccounts } from "../../schema/billing";
import {
	type CreditNoticeDeliveryChannel,
	CREDIT_NOTICE_DELIVERY_CHANNELS,
	billingCreditNoticeDeliveries as schemaBillingCreditNoticeDeliveries,
	billingCreditNotices as schemaBillingCreditNotices,
	billingMemberCreditNotices as schemaBillingMemberCreditNotices,
} from "../../schema/billing-credits";
import { organizationMembers as schemaOrganizationMembers } from "../../schema/organization-members";
import {
	type CreditNoticeRecipient,
	adminMembersQuery,
	filterOnly,
	groupAdminRecipients,
} from "./credit-notice-recipients";

function creditNoticeDeliveryId(input: {
	organizationId: string;
	periodStart: string;
	threshold: number;
	/** The capped member's sign-in subject; '' for the organization's notice. */
	subjectKey?: string;
	channel: CreditNoticeDeliveryChannel;
	recipientUserId: string;
}): string {
	return [
		"credit-notice",
		input.organizationId,
		input.periodStart,
		input.threshold,
		...(input.subjectKey ? [input.subjectKey] : []),
		input.channel,
		input.recipientUserId,
	].join(":");
}

export interface PlanCreditNoticeDeliveriesResult {
	notices: number;
	queued: number;
	/** Notices from a period that already ended; stamped, nothing queued. */
	stale: number;
}

/** D1 binds at most 100 parameters per statement; a delivery row binds 13. */
const DELIVERY_INSERT_CHUNK_ROWS = 7;

/**
 * Queue deliveries for notices not yet planned. One read finds the notices,
 * one finds their recipients, and one batch writes every outbox row with
 * every stamp, so a crash leaves them unplanned and the next run redoes them
 * without duplicates.
 */
export async function planCreditNoticeDeliveries(
	db: DbQueryClient,
	input: { now: string; limit?: number },
): Promise<PlanCreditNoticeDeliveriesResult> {
	const billingCreditNotices = coreTable(db, schemaBillingCreditNotices);
	const billingMemberCreditNotices = coreTable(
		db,
		schemaBillingMemberCreditNotices,
	);
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	const billingCreditNoticeDeliveries = coreTable(
		db,
		schemaBillingCreditNoticeDeliveries,
	);
	const organizationMembers = coreTable(db, schemaOrganizationMembers);
	const [notices, memberNotices] = await db.batch([
		db
			.select({
				organizationId: billingCreditNotices.organizationId,
				periodStart: billingCreditNotices.periodStart,
				threshold: billingCreditNotices.threshold,
				accountPeriodStart: sql<
					string | null
				>`${billingAccounts.periodStart}`.as("account_period_start"),
				accountPeriodEnd: sql<string | null>`${billingAccounts.periodEnd}`.as(
					"account_period_end",
				),
			})
			.from(billingCreditNotices)
			.leftJoin(
				billingAccounts,
				eq(billingAccounts.organizationId, billingCreditNotices.organizationId),
			)
			.where(isNull(billingCreditNotices.deliveriesPlannedAt))
			.orderBy(asc(billingCreditNotices.reachedAt))
			.limit(input.limit ?? 50),
		// Member-cap notices: the capped member plus the billing admins.
		db
			.select({
				organizationId: billingMemberCreditNotices.organizationId,
				periodStart: billingMemberCreditNotices.periodStart,
				subjectKey: billingMemberCreditNotices.userId,
				threshold: billingMemberCreditNotices.threshold,
				accountPeriodStart: sql<
					string | null
				>`${billingAccounts.periodStart}`.as("member_account_period_start"),
				accountPeriodEnd: sql<string | null>`${billingAccounts.periodEnd}`.as(
					"member_account_period_end",
				),
			})
			.from(billingMemberCreditNotices)
			.leftJoin(
				billingAccounts,
				eq(
					billingAccounts.organizationId,
					billingMemberCreditNotices.organizationId,
				),
			)
			.where(isNull(billingMemberCreditNotices.deliveriesPlannedAt))
			.orderBy(asc(billingMemberCreditNotices.reachedAt))
			.limit(input.limit ?? 50),
	]);
	const result: PlanCreditNoticeDeliveriesResult = {
		notices: notices.length + memberNotices.length,
		queued: 0,
		stale: 0,
	};
	if (result.notices === 0) return result;
	const isCurrent = (notice: {
		periodStart: string;
		accountPeriodStart: string | null;
		accountPeriodEnd: string | null;
	}) =>
		notice.accountPeriodStart === notice.periodStart &&
		notice.accountPeriodEnd !== null &&
		notice.accountPeriodEnd > input.now;
	const currentNotices = notices.filter(isCurrent);
	const currentMemberNotices = memberNotices.filter(isCurrent);
	result.stale =
		result.notices - currentNotices.length - currentMemberNotices.length;

	const organizationIds = [
		...new Set(
			[...currentNotices, ...currentMemberNotices].map(
				(notice) => notice.organizationId,
			),
		),
	];
	const [adminRows, memberRows] =
		organizationIds.length === 0
			? [[], []]
			: await db.batch([
					adminMembersQuery(db, organizationIds),
					// Over-reads pairs across organizations; the key match below picks exact ones.
					db
						.select({
							organizationId: organizationMembers.organizationId,
							descopeUserId: organizationMembers.descopeUserId,
							userId: organizationMembers.userId,
							email: organizationMembers.email,
						})
						.from(organizationMembers)
						.where(
							and(
								anyIds(
									db,
									organizationMembers.organizationId,
									currentMemberNotices.map((notice) => notice.organizationId),
								),
								anyIds(
									db,
									organizationMembers.descopeUserId,
									currentMemberNotices.map((notice) => notice.subjectKey),
								),
								eq(filterOnly(db, organizationMembers.status), "active"),
							),
						)
						.orderBy(asc(organizationMembers.id)),
				]);
	const admins = groupAdminRecipients(adminRows);
	// The member a member-cap notice is about: their canonical user id when the
	// organization member row has one, else their sign-in subject.
	const members = new Map<string, CreditNoticeRecipient>();
	for (const row of memberRows) {
		const key = `${row.organizationId}\u0000${row.descopeUserId}`;
		if (!members.has(key))
			members.set(key, {
				userId: row.userId ?? row.descopeUserId,
				email: row.email.trim(),
			});
	}

	type DeliveryRow = typeof billingCreditNoticeDeliveries.$inferInsert;
	const rows: DeliveryRow[] = [];
	const queue = (
		notice: { organizationId: string; periodStart: string; threshold: number },
		subjectKey: string,
		recipients: CreditNoticeRecipient[],
	) => {
		for (const recipient of recipients)
			for (const channel of CREDIT_NOTICE_DELIVERY_CHANNELS)
				rows.push({
					id: creditNoticeDeliveryId({
						organizationId: notice.organizationId,
						periodStart: notice.periodStart,
						threshold: notice.threshold,
						subjectKey,
						channel,
						recipientUserId: recipient.userId,
					}),
					organizationId: notice.organizationId,
					periodStart: notice.periodStart,
					threshold: notice.threshold,
					subjectKey,
					channel,
					recipientUserId: recipient.userId,
					recipientEmail: recipient.email,
					status: "pending",
					nextAttemptAt: input.now,
					createdAt: input.now,
					updatedAt: input.now,
				});
	};
	for (const notice of currentNotices)
		queue(notice, "", admins.get(notice.organizationId) ?? []);
	for (const notice of currentMemberNotices) {
		const member = members.get(
			`${notice.organizationId}\u0000${notice.subjectKey}`,
		);
		// The capped member hears about their own cap; when they are also an
		// admin, their one row still uses the member copy.
		queue(notice, notice.subjectKey, [
			...(member ? [member] : []),
			...(admins.get(notice.organizationId) ?? []).filter(
				(admin) => admin.userId !== member?.userId,
			),
		]);
	}
	result.queued = rows.length;

	const stamps = [
		...notices.map((notice) =>
			db
				.update(billingCreditNotices)
				.set({ deliveriesPlannedAt: input.now })
				.where(
					and(
						eq(billingCreditNotices.organizationId, notice.organizationId),
						eq(billingCreditNotices.periodStart, notice.periodStart),
						eq(billingCreditNotices.threshold, notice.threshold),
						isNull(billingCreditNotices.deliveriesPlannedAt),
					),
				),
		),
		...memberNotices.map((notice) =>
			db
				.update(billingMemberCreditNotices)
				.set({ deliveriesPlannedAt: input.now })
				.where(
					and(
						eq(
							billingMemberCreditNotices.organizationId,
							notice.organizationId,
						),
						eq(billingMemberCreditNotices.periodStart, notice.periodStart),
						eq(billingMemberCreditNotices.userId, notice.subjectKey),
						eq(billingMemberCreditNotices.threshold, notice.threshold),
						isNull(billingMemberCreditNotices.deliveriesPlannedAt),
					),
				),
		),
	];
	const inserts = chunkForBoundParams(rows, DELIVERY_INSERT_CHUNK_ROWS).map(
		(chunk) =>
			db
				.insert(billingCreditNoticeDeliveries)
				.values(chunk)
				.onConflictDoNothing(),
	);
	// One batch: the rows and the stamps land together or not at all.
	await db.batch(batchNonEmpty([...stamps, ...inserts]));
	return result;
}
