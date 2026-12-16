/**
 * Billing credits: top-up packs and purchases, credit consumption, usage
 * totals, caps, notices and their deliveries, reset grants and the Stripe
 * credit meter outbox.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	check,
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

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

/** Immutable commercial version of one one-time credit top-up pack. */
export const billingTopUpPackVersions = sqliteTable(
	"billing_top_up_pack_versions",
	{
		id: text("id").primaryKey(),
		packKey: text("pack_key").notNull(),
		version: integer("version").notNull(),
		status: text("status", { enum: BILLING_TOP_UP_PACK_STATUSES })
			.notNull()
			.default("draft"),
		name: text("name").notNull(),
		currency: text("currency").notNull().default("eur"),
		priceMicros: integer("price_micros").notNull(),
		credits: integer("credits").notNull(),
		validMonths: integer("valid_months").notNull(),
		stripeEnvironment: text("stripe_environment", {
			enum: ["test", "live"],
		}).notNull(),
		stripeLookupKey: text("stripe_lookup_key").notNull(),
		effectiveAt: text("effective_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_top_up_pack_version").on(
			table.packKey,
			table.version,
			table.stripeEnvironment,
		),
		uniqueIndex("uniq_billing_top_up_pack_lookup").on(
			table.stripeEnvironment,
			table.stripeLookupKey,
		),
		index("idx_billing_top_up_pack_active").on(
			table.stripeEnvironment,
			table.status,
			table.effectiveAt,
		),
		check(
			"chk_billing_top_up_pack_positive",
			sql`${table.priceMicros} > 0 AND ${table.credits} > 0 AND ${table.validMonths} > 0`,
		),
	],
);

export const BILLING_TOP_UP_SOURCES = [
	"stripe_checkout",
	"operator_grant",
	"wallet_conversion",
	"service_credit_conversion",
] as const;
export type BillingTopUpSource = (typeof BILLING_TOP_UP_SOURCES)[number];

/**
 * Purchased or granted credits that outlive one billing period. Included
 * credits are spent first, then the top-up that expires soonest.
 */
export const billingCreditTopUps = sqliteTable(
	"billing_credit_top_ups",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		credits: integer("credits").notNull(),
		consumedCredits: integer("consumed_credits").notNull().default(0),
		sourceType: text("source_type", { enum: BILLING_TOP_UP_SOURCES }).notNull(),
		sourceRef: text("source_ref"),
		packVersionId: text("pack_version_id").references(
			() => billingTopUpPackVersions.id,
		),
		idempotencyKey: text("idempotency_key").notNull(),
		expiresAt: text("expires_at").notNull(),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_credit_top_up_idempotency").on(
			table.idempotencyKey,
		),
		index("idx_billing_credit_top_up_org_expiry").on(
			table.organizationId,
			table.expiresAt,
		),
		check(
			"chk_billing_credit_top_up_amounts",
			sql`${table.credits} > 0 AND ${table.consumedCredits} >= 0 AND ${table.consumedCredits} <= ${table.credits}`,
		),
	],
);

export const BILLING_CREDIT_KINDS = ["ai", "code_run", "service"] as const;
export type BillingCreditKind = (typeof BILLING_CREDIT_KINDS)[number];

/**
 * Immutable record of credits drawn from the pool: one row per settled AI
 * call, tool run, or service operation, split into the included, top-up and
 * pay-as-you-go parts it consumed.
 */
export const billingCreditConsumptions = sqliteTable(
	"billing_credit_consumptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		tediId: text("tedi_id").references(() => tedis.id, {
			onDelete: "set null",
		}),
		userId: text("user_id"),
		kind: text("kind", { enum: BILLING_CREDIT_KINDS }).notNull(),
		/** Charge, code-run or service reservation id; unique per kind. */
		sourceRef: text("source_ref").notNull(),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		credits: integer("credits").notNull(),
		includedCredits: integer("included_credits").notNull(),
		topUpCredits: integer("top_up_credits").notNull(),
		paygCredits: integer("payg_credits").notNull(),
		/** EUR micros owed for pay-as-you-go credits; zero when not opted in. */
		paygChargeMicros: integer("payg_charge_micros").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		uniqueIndex("uniq_billing_credit_consumption_source").on(
			table.kind,
			table.sourceRef,
		),
		index("idx_billing_credit_consumption_org_period").on(
			table.organizationId,
			table.periodStart,
		),
		index("idx_billing_credit_consumption_created").on(table.createdAt),
		check(
			"chk_billing_credit_consumption_split",
			sql`${table.credits} >= 0 AND ${table.includedCredits} >= 0 AND ${table.topUpCredits} >= 0 AND ${table.paygCredits} >= 0 AND ${table.includedCredits} + ${table.topUpCredits} + ${table.paygCredits} = ${table.credits} AND ${table.paygChargeMicros} >= 0`,
		),
	],
);

export const BILLING_CREDIT_SUBJECT_KINDS = [
	"organization",
	"tedi",
	"member",
] as const;
export type BillingCreditSubjectKind =
	(typeof BILLING_CREDIT_SUBJECT_KINDS)[number];

/**
 * Running credit totals per billing period for the organization, each tedi
 * and each member. Admission reads one row per subject instead of summing
 * the period's consumptions.
 */
export const billingCreditUsageTotals = sqliteTable(
	"billing_credit_usage_totals",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		subjectKind: text("subject_kind", {
			enum: BILLING_CREDIT_SUBJECT_KINDS,
		}).notNull(),
		/** `organization`, the tedi id, or the member user id. */
		subjectKey: text("subject_key").notNull(),
		aiCredits: integer("ai_credits").notNull().default(0),
		codeRunCredits: integer("code_run_credits").notNull().default(0),
		serviceCredits: integer("service_credits").notNull().default(0),
		includedCredits: integer("included_credits").notNull().default(0),
		topUpCredits: integer("top_up_credits").notNull().default(0),
		paygCredits: integer("payg_credits").notNull().default(0),
		paygChargeMicros: integer("payg_charge_micros").notNull().default(0),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.organizationId,
				table.periodStart,
				table.subjectKind,
				table.subjectKey,
			],
		}),
	],
);

export const BILLING_CREDIT_CAP_SUBJECT_KINDS = ["tedi", "member"] as const;
export type BillingCreditCapSubjectKind =
	(typeof BILLING_CREDIT_CAP_SUBJECT_KINDS)[number];

/** Admin-set monthly credit caps for one tedi or member; no row means no cap. */
export const billingCreditCaps = sqliteTable(
	"billing_credit_caps",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		subjectKind: text("subject_kind", {
			enum: BILLING_CREDIT_CAP_SUBJECT_KINDS,
		}).notNull(),
		subjectKey: text("subject_key").notNull(),
		monthlyCapCredits: integer("monthly_cap_credits").notNull(),
		updatedBy: text("updated_by"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		primaryKey({
			columns: [table.organizationId, table.subjectKind, table.subjectKey],
		}),
		check(
			"chk_billing_credit_cap_nonnegative",
			sql`${table.monthlyCapCredits} >= 0`,
		),
	],
);

/** The 80% and 100% usage notices, raised once per billing period. */
export const billingCreditNotices = sqliteTable(
	"billing_credit_notices",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		periodStart: text("period_start").notNull(),
		threshold: integer("threshold").notNull(),
		reachedAt: text("reached_at").notNull(),
		/** Set once the notice's admin deliveries are queued; null = not yet. */
		deliveriesPlannedAt: text("deliveries_planned_at"),
	},
	(table) => [
		primaryKey({
			columns: [table.organizationId, table.periodStart, table.threshold],
		}),
		check(
			"chk_billing_credit_notice_threshold",
			sql`${table.threshold} IN (80, 100)`,
		),
		index("idx_billing_credit_notices_unplanned")
			.on(table.reachedAt)
			.where(sql`${table.deliveriesPlannedAt} IS NULL`),
	],
);

/**
 * The 80% and 100% member-cap notices, raised once per member and billing
 * period. A member's cap is their own cap row or, without one, the account's
 * default member cap, plus any admin top-ups for the period.
 */
export const billingMemberCreditNotices = sqliteTable(
	"billing_member_credit_notices",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		periodStart: text("period_start").notNull(),
		/** The member's sign-in subject, the `member` subject key in totals. */
		userId: text("user_id").notNull(),
		threshold: integer("threshold").notNull(),
		reachedAt: text("reached_at").notNull(),
		/** Set once the notice's member and admin deliveries are queued. */
		deliveriesPlannedAt: text("deliveries_planned_at"),
	},
	(table) => [
		primaryKey({
			columns: [
				table.organizationId,
				table.periodStart,
				table.userId,
				table.threshold,
			],
		}),
		check(
			"chk_billing_member_credit_notice_threshold",
			sql`${table.threshold} IN (80, 100)`,
		),
		index("idx_billing_member_credit_notices_unplanned")
			.on(table.reachedAt)
			.where(sql`${table.deliveriesPlannedAt} IS NULL`),
	],
);

/**
 * Extra credits an admin grants one member for the rest of a billing period.
 * Grants raise the member's effective cap; the rows are the top-up history
 * and record who granted each one.
 */
export const billingMemberCreditTopUps = sqliteTable(
	"billing_member_credit_top_ups",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		periodStart: text("period_start").notNull(),
		/** The member's sign-in subject, the `member` subject key in totals. */
		userId: text("user_id").notNull(),
		credits: integer("credits").notNull(),
		grantedBy: text("granted_by").notNull(),
		reason: text("reason"),
		idempotencyKey: text("idempotency_key").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_member_credit_top_up_idempotency").on(
			table.idempotencyKey,
		),
		index("idx_billing_member_credit_top_up_member").on(
			table.organizationId,
			table.periodStart,
			table.userId,
		),
		check(
			"chk_billing_member_credit_top_up_credits",
			sql`${table.credits} > 0`,
		),
	],
);

/**
 * A usage reset a Tedix platform admin grants an organization. An owner or
 * admin uses it before it expires to restore the period's included credits;
 * it is never used automatically. `resetId` names the usage reset it ran.
 */
export const billingUsageResetGrants = sqliteTable(
	"billing_usage_reset_grants",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		grantedBy: text("granted_by").notNull(),
		grantedAt: text("granted_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		reason: text("reason"),
		usedAt: text("used_at"),
		usedBy: text("used_by"),
		resetId: text("reset_id"),
	},
	(table) => [
		index("idx_billing_usage_reset_grants_org").on(
			table.organizationId,
			table.expiresAt,
		),
	],
);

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

/** Durable, idempotent export of pay-as-you-go credits to the Stripe meter. */
export const billingCreditMeterOutbox = sqliteTable(
	"billing_credit_meter_outbox",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		consumptionId: text("consumption_id")
			.notNull()
			.references(() => billingCreditConsumptions.id, {
				onDelete: "cascade",
			}),
		stripeCustomerId: text("stripe_customer_id").notNull(),
		stripeEnvironment: text("stripe_environment", {
			enum: ["test", "live"],
		}).notNull(),
		eventName: text("event_name").notNull(),
		quantity: integer("quantity").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		status: text("status", { enum: STRIPE_METER_OUTBOX_STATUSES })
			.notNull()
			.default("pending"),
		attemptCount: integer("attempt_count").notNull().default(0),
		nextAttemptAt: text("next_attempt_at").notNull(),
		leaseExpiresAt: text("lease_expires_at"),
		stripeEventId: text("stripe_event_id"),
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
		uniqueIndex("uniq_billing_credit_meter_outbox_idempotency").on(
			table.idempotencyKey,
		),
		uniqueIndex("uniq_billing_credit_meter_outbox_consumption").on(
			table.consumptionId,
		),
		index("idx_billing_credit_meter_outbox_retry").on(
			table.stripeEnvironment,
			table.status,
			table.nextAttemptAt,
			table.leaseExpiresAt,
		),
	],
);

export type BillingTopUpPackVersion =
	typeof billingTopUpPackVersions.$inferSelect;
export type BillingCreditTopUp = typeof billingCreditTopUps.$inferSelect;
export type BillingCreditConsumption =
	typeof billingCreditConsumptions.$inferSelect;
export type BillingCreditUsageTotal =
	typeof billingCreditUsageTotals.$inferSelect;
export type BillingCreditCap = typeof billingCreditCaps.$inferSelect;
export type BillingCreditNotice = typeof billingCreditNotices.$inferSelect;
export type BillingMemberCreditNotice =
	typeof billingMemberCreditNotices.$inferSelect;
export type BillingMemberCreditTopUp =
	typeof billingMemberCreditTopUps.$inferSelect;
export type BillingCreditNoticeDelivery =
	typeof billingCreditNoticeDeliveries.$inferSelect;
