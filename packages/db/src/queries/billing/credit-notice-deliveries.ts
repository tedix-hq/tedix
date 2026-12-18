/**
 * Tell organization admins when monthly credits reach 80% or 100%.
 *
 * Settlement records each threshold once per period in
 * billing_credit_notices. Planning turns a new notice into one outbox row per
 * admin and channel (Deck card, email) and stamps the notice, in one batch.
 * Rows have deterministic ids, so planning again queues nothing new. The
 * sender claims due rows under a lease, delivers, and marks them sent; a sent
 * row is never claimed again. A Deck card also has a deterministic id, so a
 * retry after a lost "sent" mark finds the card instead of adding another.
 * Rows left over when the period ends expire unsent: the month already reset.
 */

import {
	type CreditNoticeThreshold,
	CREDIT_NOTICE_THRESHOLDS,
} from "@tedix/api-contract/utils/credit-pricing";
import {
	CREDIT_NOTICE_LINK_LABEL,
	CREDIT_NOTICE_PATH,
	creditNoticeCopy,
	memberCreditNoticeCopy,
} from "@tedix/api-contract/utils/credit-notice-copy";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	and,
	asc,
	eq,
	inArray,
	isNotNull,
	isNull,
	lte,
	or,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { batchNonEmpty, chunkForBoundParams } from "../../utils/batch";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	sqliteIndexHint,
} from "../../core-store/dialect";
import { billingAccounts as schemaBillingAccounts } from "../../schema/billing";
import {
	type BillingCreditNoticeDelivery,
	type CreditNoticeDeliveryChannel,
	CREDIT_NOTICE_DELIVERY_CHANNELS,
	billingCreditNoticeDeliveries as schemaBillingCreditNoticeDeliveries,
	billingCreditNotices as schemaBillingCreditNotices,
	billingMemberCreditNotices as schemaBillingMemberCreditNotices,
} from "../../schema/billing-credits";
import { organizationMembers as schemaOrganizationMembers } from "../../schema/organization-members";
import { organizations as schemaOrganizations } from "../../schema/organizations";
import { projects as schemaProjects } from "../../schema/projects";
import {
	createWorkInteraction,
	getWorkInteraction,
} from "../work-items/interactions";

/** `metadata.schema` of the credit notice Deck card. */
export const CREDIT_NOTICE_CARD_SCHEMA = "tedix.credit-notice.v1";

/** Ten tries with backoff capped at six hours span about two days. */
const CREDIT_NOTICE_DELIVERY_MAX_ATTEMPTS = 10;

const ADMIN_ROLES = ["owner", "admin"] as const;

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

type CreditNoticeRecipient = { userId: string; email: string };

/**
 * D1 cannot size an anyIds() set, so it would seek these low-cardinality
 * columns' indexes across every organization; `+` keeps them filters there.
 */
function filterOnly(db: DbQueryClient, column: SQLWrapper): SQL {
	return sqliteIndexHint(db, column);
}

/** Active owners and admins of `organizationIds`, ordered per organization. */
function adminMembersQuery(db: DbQueryClient, organizationIds: string[]) {
	const organizationMembers = coreTable(db, schemaOrganizationMembers);
	return db
		.select({
			organizationId: organizationMembers.organizationId,
			userId: organizationMembers.userId,
			email: organizationMembers.email,
		})
		.from(organizationMembers)
		.where(
			and(
				anyIds(db, organizationMembers.organizationId, organizationIds),
				eq(filterOnly(db, organizationMembers.status), "active"),
				eq(filterOnly(db, organizationMembers.kind), "human"),
				inArray(filterOnly(db, organizationMembers.role), [...ADMIN_ROLES]),
				isNotNull(organizationMembers.userId),
			),
		)
		.orderBy(
			asc(organizationMembers.organizationId),
			asc(organizationMembers.id),
		);
}

/** One recipient per user with a usable email, keyed by organization. */
function groupAdminRecipients(
	rows: Array<{ organizationId: string; userId: string | null; email: string }>,
): Map<string, CreditNoticeRecipient[]> {
	const byOrganization = new Map<string, CreditNoticeRecipient[]>();
	const seen = new Set<string>();
	for (const row of rows) {
		const email = row.email.trim();
		const key = `${row.organizationId}\u0000${row.userId}`;
		if (!row.userId || !email || seen.has(key)) continue;
		seen.add(key);
		const recipients = byOrganization.get(row.organizationId) ?? [];
		recipients.push({ userId: row.userId, email });
		byOrganization.set(row.organizationId, recipients);
	}
	return byOrganization;
}

/** Active people who can manage billing: owners and admins, one per user. */
export async function listCreditNoticeRecipients(
	db: DbQueryClient,
	organizationId: string,
): Promise<CreditNoticeRecipient[]> {
	const rows = await adminMembersQuery(db, [organizationId]);
	return groupAdminRecipients(rows).get(organizationId) ?? [];
}

/** Active owners and admins who can receive an Inbox card. */
export async function listNoticeAdminUserIds(
	db: DbQueryClient,
	organizationId: string,
): Promise<string[]> {
	const rows = await adminMembersQuery(db, [organizationId]);
	return [...new Set(rows.flatMap(({ userId }) => (userId ? [userId] : [])))];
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

export interface ClaimedCreditNoticeDelivery extends BillingCreditNoticeDelivery {
	threshold: CreditNoticeThreshold;
	organizationName: string | null;
	periodEnd: string;
	/** Member-cap notice: the capped member's display name. */
	memberLabel: string | null;
	/** Member-cap notice: the delivery goes to the capped member themself. */
	recipientIsSubject: boolean;
}

/** Rows that may be (re)sent now: pending, failed, or a lapsed lease. */
function claimable(
	billingCreditNoticeDeliveries: typeof schemaBillingCreditNoticeDeliveries,
	now: string,
) {
	return and(
		inArray(billingCreditNoticeDeliveries.status, [
			"pending",
			"failed",
			"sending",
		]),
		lte(billingCreditNoticeDeliveries.nextAttemptAt, now),
		or(
			eq(billingCreditNoticeDeliveries.status, "pending"),
			eq(billingCreditNoticeDeliveries.status, "failed"),
			lte(billingCreditNoticeDeliveries.leaseExpiresAt, now),
		),
	);
}

/**
 * Expire rows whose period ended, then lease up to `limit` due rows. Only a
 * row whose organization is still in the notice's period is claimed.
 */
export async function claimCreditNoticeDeliveries(
	db: DbQueryClient,
	input: { now: string; leaseExpiresAt: string; limit: number },
): Promise<{ claimed: ClaimedCreditNoticeDelivery[]; expired: number }> {
	const billingCreditNoticeDeliveries = coreTable(
		db,
		schemaBillingCreditNoticeDeliveries,
	);
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	// One write batch: the expiry, then the lease of the oldest due rows.
	const [expired, leased] = await db.batch([
		db
			.update(billingCreditNoticeDeliveries)
			.set({ status: "expired", leaseExpiresAt: null, updatedAt: input.now })
			.where(
				and(
					inArray(billingCreditNoticeDeliveries.status, [
						"pending",
						"failed",
						"sending",
					]),
					or(
						eq(billingCreditNoticeDeliveries.status, "pending"),
						eq(billingCreditNoticeDeliveries.status, "failed"),
						lte(billingCreditNoticeDeliveries.leaseExpiresAt, input.now),
					),
					sql`NOT EXISTS (
					SELECT 1 FROM ${billingAccounts}
					WHERE ${billingAccounts.organizationId} = ${billingCreditNoticeDeliveries.organizationId}
						AND ${billingAccounts.periodStart} = ${billingCreditNoticeDeliveries.periodStart}
						AND ${billingAccounts.periodEnd} > ${input.now}
				)`,
				),
			)
			.returning({ id: billingCreditNoticeDeliveries.id }),
		db
			.update(billingCreditNoticeDeliveries)
			.set({
				status: "sending",
				leaseExpiresAt: input.leaseExpiresAt,
				updatedAt: input.now,
			})
			.where(
				and(
					// bound-params: a subquery, not a caller list; it binds no ids.
					inArray(
						billingCreditNoticeDeliveries.id,
						db
							.select({ id: billingCreditNoticeDeliveries.id })
							.from(billingCreditNoticeDeliveries)
							.where(claimable(billingCreditNoticeDeliveries, input.now))
							.orderBy(asc(billingCreditNoticeDeliveries.createdAt))
							.limit(input.limit),
					),
					// Rechecked on the row itself, so a parallel claim leases it once.
					claimable(billingCreditNoticeDeliveries, input.now),
				),
			)
			.returning(),
	]);
	if (leased.length === 0) return { claimed: [], expired: expired.length };

	// Display context: the organization's period, and for member-cap notices
	// who the capped member is and which recipient is the member themself.
	const organizations = coreTable(db, schemaOrganizations);
	const organizationMembers = coreTable(db, schemaOrganizationMembers);
	const memberSubjects = leased.filter((row) => row.subjectKey !== "");
	const [organizationRows, memberRows] = await db.batch([
		db
			.select({
				organizationId: billingAccounts.organizationId,
				organizationName: organizations.name,
				periodStart: billingAccounts.periodStart,
				periodEnd: billingAccounts.periodEnd,
			})
			.from(billingAccounts)
			.innerJoin(
				organizations,
				eq(organizations.id, billingAccounts.organizationId),
			)
			.where(
				anyIds(db, billingAccounts.organizationId, [
					...new Set(leased.map((row) => row.organizationId)),
				]),
			),
		// Over-reads pairs across organizations; the keyed lookup picks exact ones.
		db
			.select({
				organizationId: organizationMembers.organizationId,
				descopeUserId: organizationMembers.descopeUserId,
				userId: organizationMembers.userId,
				name: organizationMembers.name,
				email: organizationMembers.email,
			})
			.from(organizationMembers)
			.where(
				and(
					anyIds(
						db,
						organizationMembers.organizationId,
						memberSubjects.map((row) => row.organizationId),
					),
					anyIds(
						db,
						organizationMembers.descopeUserId,
						memberSubjects.map((row) => row.subjectKey),
					),
				),
			),
	]);
	const context = new Map(
		organizationRows.map((row) => [row.organizationId, row]),
	);
	const memberContext = new Map<
		string,
		{ recipientUserId: string; label: string }
	>();
	for (const row of memberRows)
		memberContext.set(`${row.organizationId}\u0000${row.descopeUserId}`, {
			recipientUserId: row.userId ?? row.descopeUserId,
			label: row.name?.trim() || row.email,
		});
	const claimed: ClaimedCreditNoticeDelivery[] = [];
	for (const row of leased) {
		const org = context.get(row.organizationId);
		if (
			!org ||
			!(CREDIT_NOTICE_THRESHOLDS as readonly number[]).includes(row.threshold)
		)
			continue;
		const member =
			row.subjectKey === ""
				? undefined
				: memberContext.get(`${row.organizationId}\u0000${row.subjectKey}`);
		claimed.push({
			...row,
			threshold: row.threshold as CreditNoticeThreshold,
			organizationName: org.organizationName,
			periodEnd: org.periodEnd,
			memberLabel: member?.label ?? null,
			recipientIsSubject:
				row.subjectKey !== "" &&
				row.recipientUserId === (member?.recipientUserId ?? row.subjectKey),
		});
	}
	return { claimed, expired: expired.length };
}

export async function markCreditNoticeDeliverySent(
	db: DbQueryClient,
	input: { id: string; deliveryRef: string | null; now: string },
): Promise<void> {
	const billingCreditNoticeDeliveries = coreTable(
		db,
		schemaBillingCreditNoticeDeliveries,
	);
	await db
		.update(billingCreditNoticeDeliveries)
		.set({
			status: "sent",
			deliveryRef: input.deliveryRef,
			sentAt: input.now,
			leaseExpiresAt: null,
			lastError: null,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingCreditNoticeDeliveries.id, input.id),
				eq(billingCreditNoticeDeliveries.status, "sending"),
			),
		);
}

export async function markCreditNoticeDeliveryFailed(
	db: DbQueryClient,
	input: {
		id: string;
		error: string;
		nextAttemptAt: string;
		now: string;
		maxAttempts?: number;
	},
): Promise<void> {
	const maxAttempts = input.maxAttempts ?? CREDIT_NOTICE_DELIVERY_MAX_ATTEMPTS;
	const billingCreditNoticeDeliveries = coreTable(
		db,
		schemaBillingCreditNoticeDeliveries,
	);
	await db
		.update(billingCreditNoticeDeliveries)
		.set({
			status: sql`CASE WHEN ${billingCreditNoticeDeliveries.attemptCount} + 1 >= ${maxAttempts} THEN 'dead' ELSE 'failed' END`,
			attemptCount: sql`${billingCreditNoticeDeliveries.attemptCount} + 1`,
			nextAttemptAt: input.nextAttemptAt,
			leaseExpiresAt: null,
			lastError: input.error.slice(0, 2_000),
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingCreditNoticeDeliveries.id, input.id),
				eq(billingCreditNoticeDeliveries.status, "sending"),
			),
		);
}

/** A UUID-shaped id derived from the delivery id, stable across retries. */
export async function creditNoticeCardId(deliveryId: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(deliveryId),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The organization's oldest active project; a Deck card needs one. */
export async function noticeProjectId(
	db: DbQueryClient,
	organizationId: string,
): Promise<string | null> {
	const projects = coreTable(db, schemaProjects);
	const [project] = await db
		.select({ id: projects.id })
		.from(projects)
		.where(
			and(
				eq(projects.orgId, organizationId),
				eq(projects.status, "active"),
				// The private agent-review project is not a place for owner notices.
				sql`${jsonRead(db, projects.metadata, ["agentReviewTriage"])} IS NULL`,
			),
		)
		.orderBy(asc(projects.createdAt), asc(projects.id))
		.limit(1);
	return project?.id ?? null;
}

/**
 * Put the notice on the admin's Deck. Returns the card id; an existing card
 * with the same id counts as delivered.
 */
export async function deliverCreditNoticeDeckCard(
	db: DbQueryClient,
	input: { delivery: ClaimedCreditNoticeDelivery; now: string },
): Promise<string> {
	const { delivery } = input;
	const id = await creditNoticeCardId(delivery.id);
	const existing = await getWorkInteraction(db, {
		orgId: delivery.organizationId,
		interactionId: id,
	});
	if (existing) return id;
	const projectId = await noticeProjectId(db, delivery.organizationId);
	if (!projectId) throw new Error("no_work_context: no active project");
	const isMemberNotice = delivery.subjectKey !== "";
	const copy = isMemberNotice
		? memberCreditNoticeCopy({
				threshold: delivery.threshold,
				memberName: delivery.memberLabel,
				recipientIsSubject: delivery.recipientIsSubject,
				organizationName: delivery.organizationName,
			})
		: creditNoticeCopy({
				threshold: delivery.threshold,
				organizationName: delivery.organizationName,
			});
	const link = `[${CREDIT_NOTICE_LINK_LABEL}](${CREDIT_NOTICE_PATH})`;
	const recommendation = isMemberNotice
		? delivery.recipientIsSubject
			? "An admin can top you up or raise your cap for the rest of the month."
			: `Open ${link} to top ${delivery.memberLabel ?? "the member"} up or raise their cap.`
		: `Open ${link} to buy a credit pack or turn on pay-as-you-go.`;
	const decision = DecisionEnvelopeSchema.parse({
		version: 1,
		kind: "decision",
		classId: isMemberNotice
			? "billing.member_credit_notice"
			: "billing.credit_notice",
		proposal: copy.subject,
		whyNow: copy.story,
		recommendation,
		preview: {
			body: `Nothing is bought or changed from this card. You choose in ${CREDIT_NOTICE_LINK_LABEL}.`,
		},
		reversibility: "two_way",
		// An owner's spending choice: it belongs on the Deck, not the Feed.
		tasteOrStrategy: true,
		protectedEffects: [],
		blastRadius: isMemberNotice
			? `Work by ${delivery.memberLabel ?? "the capped member"}`
			: "Tedis and tool runs in your organization",
		confidence: null,
		costOfWaiting:
			delivery.threshold === 100
				? isMemberNotice
					? "Work the member starts stays paused until the month resets or an admin tops them up."
					: "Tedis and tool runs stay paused until the month resets."
				: isMemberNotice
					? "At 100%, work the member starts pauses until the month resets or an admin tops them up."
					: "At 100%, tedis and tool runs pause until the month resets.",
		reasoning: copy.story,
		informational: true,
		options: [
			{
				id: "seen",
				label: "Got it",
				intent: "approve",
				consequence: "Closes this card. Nothing is bought or changed.",
				cost: "None",
			},
			{
				id: "later",
				label: "Later",
				intent: "later",
				consequence: "Keeps this card open.",
				cost: "None",
			},
		],
	});
	try {
		await createWorkInteraction(db, {
			id,
			orgId: delivery.organizationId,
			projectId,
			kind: "question",
			subject: copy.subject,
			prompt: `${copy.story}\n\n${link}`,
			creator: { type: "system", id: "tedix" },
			targetType: "user",
			targetId: delivery.recipientUserId,
			expiresAt: delivery.periodEnd,
			metadata: {
				schema: CREDIT_NOTICE_CARD_SCHEMA,
				threshold: delivery.threshold,
				periodStart: delivery.periodStart,
				subjectKey: delivery.subjectKey || null,
				deliveryId: delivery.id,
				triage: { status: "ok", urgency: "now" },
				decisionDeck: decision,
			},
			now: input.now,
		});
	} catch (error) {
		if (
			!(await getWorkInteraction(db, {
				orgId: delivery.organizationId,
				interactionId: id,
			}))
		)
			throw error;
	}
	return id;
}
