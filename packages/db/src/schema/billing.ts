/**
 * Canonical Tedix billing, entitlement, credit, and metered-usage schema.
 *
 * D1 is the financial control-plane source of truth. Provider ledgers and
 * Stripe are projections: provider rows settle reservations, while a durable
 * outbox exports pay-as-you-go credits without making either vendor
 * authoritative.
 *
 * Customers are billed and limited in Tedix credits (1 credit = EUR 0.01)
 * from one monthly pool per organization. Provider cost stays in USD micros
 * and token counts stay as cost evidence; neither is a customer limit.
 */

import type { CreditFxRate } from "@tedix/api-contract/schemas/billing";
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

export const BILLING_PLAN_KEYS = [
	"starter",
	"growth",
	"business",
	"solo",
	"startup",
	"agency",
	"enterprise",
	"group",
] as const;
export type BillingPlanKey = (typeof BILLING_PLAN_KEYS)[number];

export const BILLING_PLAN_STATUSES = ["draft", "active", "retired"] as const;
export type BillingPlanStatus = (typeof BILLING_PLAN_STATUSES)[number];

export const billingPlanVersions = sqliteTable(
	"billing_plan_versions",
	{
		id: text("id").primaryKey(),
		planKey: text("plan_key", { enum: BILLING_PLAN_KEYS }).notNull(),
		version: integer("version").notNull(),
		status: text("status", { enum: BILLING_PLAN_STATUSES })
			.notNull()
			.default("draft"),
		name: text("name").notNull(),
		currency: text("currency").notNull().default("usd"),
		monthlyPriceMicros: integer("monthly_price_micros").notNull().default(0),
		annualPriceMicros: integer("annual_price_micros").notNull().default(0),
		/** Tedix credits included each billing period (1 credit = EUR 0.01). */
		includedMonthlyCredits: integer("included_monthly_credits")
			.notNull()
			.default(0),
		/** ECB reference rate pinned for converting USD provider cost to EUR credits. */
		creditFx: text("credit_fx", { mode: "json" }).$type<CreditFxRate>(),
		maxTedis: integer("max_tedis").notNull(),
		maxCronJobsPerTedi: integer("max_cron_jobs_per_tedi").notNull(),
		maxIterationsPerTask: integer("max_iterations_per_task").notNull(),
		allowOverage: integer("allow_overage", { mode: "boolean" })
			.notNull()
			.default(false),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		effectiveAt: text("effective_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_plan_key_version").on(
			table.planKey,
			table.version,
		),
		index("idx_billing_plan_active").on(
			table.planKey,
			table.status,
			table.effectiveAt,
		),
	],
);

export const BILLING_ACCOUNT_STATUSES = [
	"trial",
	"active",
	"past_due",
	"cancelled",
	"suspended",
] as const;
export type BillingAccountStatus = (typeof BILLING_ACCOUNT_STATUSES)[number];

export const BILLING_MODES = [
	"trial",
	"stripe",
	"invoice",
	"internal",
] as const;
export type BillingMode = (typeof BILLING_MODES)[number];

/** Effective entitlement pinned to a plan version for one organization. */
export const billingAccounts = sqliteTable(
	"billing_accounts",
	{
		organizationId: text("organization_id")
			.primaryKey()
			.references(() => organizations.id, { onDelete: "cascade" }),
		planVersionId: text("plan_version_id")
			.notNull()
			.references(() => billingPlanVersions.id),
		status: text("status", { enum: BILLING_ACCOUNT_STATUSES })
			.notNull()
			.default("trial"),
		billingMode: text("billing_mode", { enum: BILLING_MODES })
			.notNull()
			.default("trial"),
		stripeEnvironment: text("stripe_environment", {
			enum: ["test", "live"],
		}),
		stripeCustomerId: text("stripe_customer_id"),
		stripeSubscriptionId: text("stripe_subscription_id"),
		stripeCancelAtPeriodEnd: integer("stripe_cancel_at_period_end", {
			mode: "boolean",
		}),
		stripeWebhookCustomerKey: text("stripe_webhook_customer_key"),
		stripeWebhookEventCreatedAt: integer("stripe_webhook_event_created_at"),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		/**
		 * Admin opt-in for priced overage. Off by default: a plan that sells
		 * overage still stops at its included allowance until an organization
		 * admin turns this on, and `hard_spend_limit_micros` then carries the
		 * monthly cap (plan currency) at which admission stops again.
		 */
		overageEnabled: integer("overage_enabled", { mode: "boolean" })
			.notNull()
			.default(false),
		hardSpendLimitMicros: integer("hard_spend_limit_micros"),
		/** Operator-set included credits per period; null uses the plan value. */
		includedCreditsOverride: integer("included_credits_override"),
		/**
		 * Admin-set default monthly cap applied to every member without an
		 * explicit cap row; null leaves uncapped members uncapped.
		 */
		defaultMemberCapCredits: integer("default_member_cap_credits"),
		graceEndsAt: text("grace_ends_at"),
		entitlementVersion: integer("entitlement_version").notNull().default(1),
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
		index("idx_billing_account_status").on(table.status, table.periodEnd),
		index("idx_billing_account_stripe_environment").on(table.stripeEnvironment),
		uniqueIndex("uniq_billing_account_stripe_customer")
			.on(table.stripeEnvironment, table.stripeCustomerId)
			.where(sql`${table.stripeCustomerId} IS NOT NULL`),
		uniqueIndex("uniq_billing_account_stripe_subscription")
			.on(table.stripeEnvironment, table.stripeSubscriptionId)
			.where(sql`${table.stripeSubscriptionId} IS NOT NULL`),
		index("idx_billing_account_plan").on(table.planVersionId),
	],
);

export const BILLING_INFERENCE_POLICY_SCOPES = [
	"organization",
	"tedi",
] as const;
export type BillingInferencePolicyScope =
	(typeof BILLING_INFERENCE_POLICY_SCOPES)[number];

/**
 * Explicit inference-admission policy. Plan defaults are materialized into the
 * organization row; an optional tedi row can only narrow that boundary.
 */
export const billingInferencePolicies = sqliteTable(
	"billing_inference_policies",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		scope: text("scope", { enum: BILLING_INFERENCE_POLICY_SCOPES }).notNull(),
		/** Stable uniqueness key: `organization` or the tedi UUID. */
		subjectKey: text("subject_key").notNull(),
		tediId: text("tedi_id").references(() => tedis.id, {
			onDelete: "cascade",
		}),
		allowedModelTiers: text("allowed_model_tiers", { mode: "json" }).$type<
			Array<"economy" | "balanced" | "frontier">
		>(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_inference_policy_subject").on(
			table.organizationId,
			table.scope,
			table.subjectKey,
		),
		index("idx_billing_inference_policy_tedi").on(table.tediId),
		check(
			"chk_billing_inference_policy_subject",
			sql`(${table.scope} = 'organization' AND ${table.subjectKey} = 'organization' AND ${table.tediId} IS NULL) OR (${table.scope} = 'tedi' AND ${table.subjectKey} = ${table.tediId} AND ${table.tediId} IS NOT NULL)`,
		),
	],
);

export const STRIPE_WEBHOOK_EVENT_STATUSES = [
	"processing",
	"processed",
	"failed",
] as const;
export type StripeWebhookEventStatus =
	(typeof STRIPE_WEBHOOK_EVENT_STATUSES)[number];

/**
 * Durable Stripe delivery receipt and lease. Stripe may deliver duplicates and
 * does not guarantee event order, so handlers claim an event ID before side
 * effects and retain the canonical subscription entity key for stale checks.
 */
export const stripeWebhookEvents = sqliteTable(
	"stripe_webhook_events",
	{
		eventId: text("event_id").primaryKey(),
		eventType: text("event_type").notNull(),
		entityKey: text("entity_key").notNull(),
		eventCreatedAt: integer("event_created_at").notNull(),
		status: text("status", { enum: STRIPE_WEBHOOK_EVENT_STATUSES })
			.notNull()
			.default("processing"),
		attemptCount: integer("attempt_count").notNull().default(1),
		leaseExpiresAt: text("lease_expires_at"),
		outcome: text("outcome"),
		lastError: text("last_error"),
		processedAt: text("processed_at"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_stripe_webhook_entity_created").on(
			table.entityKey,
			table.eventCreatedAt,
		),
		index("idx_stripe_webhook_status_lease").on(
			table.status,
			table.leaseExpiresAt,
		),
	],
);

export const BILLING_RECONCILIATION_STATUSES = [
	"pending",
	"matched",
	"variance",
	"approved",
] as const;
export type BillingReconciliationStatus =
	(typeof BILLING_RECONCILIATION_STATUSES)[number];

/**
 * Provider-authoritative period reconciliation. This is deliberately separate
 * from customer metering: Azure invoice cost can be pending while Gateway
 * token usage is already safe to meter.
 */
export const billingProviderReconciliations = sqliteTable(
	"billing_provider_reconciliations",
	{
		id: text("id").primaryKey(),
		provider: text("provider").notNull(),
		providerResource: text("provider_resource").notNull().default(""),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		ledgerCostMicros: integer("ledger_cost_micros").notNull(),
		providerCostMicros: integer("provider_cost_micros").notNull(),
		varianceMicros: integer("variance_micros").notNull(),
		usageRowCount: integer("usage_row_count").notNull().default(0),
		status: text("status", { enum: BILLING_RECONCILIATION_STATUSES })
			.notNull()
			.default("pending"),
		evidenceRef: text("evidence_ref"),
		reconciledBy: text("reconciled_by"),
		reconciledAt: text("reconciled_at"),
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
		uniqueIndex("uniq_billing_provider_reconciliation").on(
			table.provider,
			table.providerResource,
			table.periodStart,
			table.periodEnd,
		),
		index("idx_billing_provider_reconciliation_status").on(
			table.status,
			table.periodEnd,
		),
	],
);

export type BillingPlanVersion = typeof billingPlanVersions.$inferSelect;
export type NewBillingPlanVersion = typeof billingPlanVersions.$inferInsert;
export type BillingAccount = typeof billingAccounts.$inferSelect;
export type NewBillingAccount = typeof billingAccounts.$inferInsert;
export type BillingInferencePolicy =
	typeof billingInferencePolicies.$inferSelect;
export type NewBillingInferencePolicy =
	typeof billingInferencePolicies.$inferInsert;
export type StripeWebhookEvent = typeof stripeWebhookEvents.$inferSelect;
export type NewStripeWebhookEvent = typeof stripeWebhookEvents.$inferInsert;
export type BillingProviderReconciliation =
	typeof billingProviderReconciliations.$inferSelect;
export type NewBillingProviderReconciliation =
	typeof billingProviderReconciliations.$inferInsert;
