/**
 * Billing credits: top-up packs and purchases, credit consumption, usage
 * totals, caps, notices and their deliveries, reset grants and the Stripe
 * credit meter outbox.
 */

import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";

export const STRIPE_METER_OUTBOX_STATUSES = [
	"pending",
	"sending",
	"sent",
	"failed",
	// Terminal dead-letter: the attempt ceiling was exhausted. Never re-claimed;
	// requires operator intervention (fix the Stripe entity, reset to pending).
	"dead",
] as const;
export type StripeMeterOutboxStatus =
	(typeof STRIPE_METER_OUTBOX_STATUSES)[number];

export const BILLING_TOP_UP_PACK_STATUSES = [
	"draft",
	"active",
	"retired",
] as const;
export type BillingTopUpPackStatus =
	(typeof BILLING_TOP_UP_PACK_STATUSES)[number];

export const BILLING_TOP_UP_SOURCES = [
	"stripe_checkout",
	"operator_grant",
	"wallet_conversion",
	"service_credit_conversion",
] as const;
export type BillingTopUpSource = (typeof BILLING_TOP_UP_SOURCES)[number];

export const BILLING_CREDIT_KINDS = ["ai", "code_run", "service"] as const;
export type BillingCreditKind = (typeof BILLING_CREDIT_KINDS)[number];

export const BILLING_CREDIT_SUBJECT_KINDS = [
	"organization",
	"tedi",
	"member",
] as const;
export type BillingCreditSubjectKind =
	(typeof BILLING_CREDIT_SUBJECT_KINDS)[number];

export const BILLING_CREDIT_CAP_SUBJECT_KINDS = ["tedi", "member"] as const;
export type BillingCreditCapSubjectKind =
	(typeof BILLING_CREDIT_CAP_SUBJECT_KINDS)[number];

export const CREDIT_NOTICE_DELIVERY_CHANNELS = ["deck", "email"] as const;
export type CreditNoticeDeliveryChannel =
	(typeof CREDIT_NOTICE_DELIVERY_CHANNELS)[number];

export const CREDIT_NOTICE_DELIVERY_STATUSES = [
	"pending",
	"sending",
	"sent",
	"failed",
	// Terminal: the attempt ceiling was reached.
	"dead",
	// Terminal: the billing period ended before delivery; the notice is stale.
	"expired",
] as const;
export type CreditNoticeDeliveryStatus =
	(typeof CREDIT_NOTICE_DELIVERY_STATUSES)[number];

/**
 * Durable outbox telling each organization admin about a usage notice: one
 * row per notice, channel and admin. The id is deterministic, so planning
 * twice queues nothing new, and a row marked sent is never claimed again.
 */
export const billingCreditNoticeDeliveries = sqliteTable(
	"billing_credit_notice_deliveries",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		periodStart: text("period_start").notNull(),
		threshold: integer("threshold").notNull(),
		channel: text("channel", {
			enum: CREDIT_NOTICE_DELIVERY_CHANNELS,
		}).notNull(),
		/**
		 * '' for the organization's notice; the member's sign-in subject for a
		 * member-cap notice, so one member's deliveries do not dedupe against
		 * another's.
		 */
		subjectKey: text("subject_key").notNull().default(""),
		recipientUserId: text("recipient_user_id").notNull(),
		recipientEmail: text("recipient_email").notNull(),
		status: text("status", { enum: CREDIT_NOTICE_DELIVERY_STATUSES })
			.notNull()
			.default("pending"),
		attemptCount: integer("attempt_count").notNull().default(0),
		nextAttemptAt: text("next_attempt_at").notNull(),
		leaseExpiresAt: text("lease_expires_at"),
		/** The Deck card id or the email provider's message id. */
		deliveryRef: text("delivery_ref"),
		lastError: text("last_error"),
		sentAt: text("sent_at"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_credit_notice_delivery").on(
			table.organizationId,
			table.periodStart,
			table.threshold,
			table.subjectKey,
			table.channel,
			table.recipientUserId,
		),
		index("idx_billing_credit_notice_delivery_retry").on(
			table.status,
			table.nextAttemptAt,
		),
		check(
			"chk_billing_credit_notice_delivery_threshold",
			sql`${table.threshold} IN (80, 100)`,
		),
	],
);
export type BillingCreditNoticeDelivery =
	typeof billingCreditNoticeDeliveries.$inferSelect;
