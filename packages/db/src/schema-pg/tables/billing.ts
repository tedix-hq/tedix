/** Plans, credits, usage charges and provider costs. */
import type {
	BillingAccountStatus,
	BillingInferencePolicyScope,
	BillingMode,
	BillingPlanKey,
	BillingPlanStatus,
	BillingReconciliationStatus,
	StripeWebhookEventStatus,
} from "../../schema/billing";
import type {
	BillingCreditSubjectKind,
	CreditNoticeDeliveryChannel,
	CreditNoticeDeliveryStatus,
} from "../../schema/billing-credits";
import type {
	BillingGatewayReconciliationStatus,
	GatewayReconciliationCoverage,
} from "../../schema/billing-gateway-reconciliations";
import type { billingProviderCostEvidenceVersions as d1BillingProviderCostEvidenceVersions } from "../../schema/billing-provider-costs";
import type {
	BillingServiceCreditReservationStatus,
	BillingServiceKey,
	BillingServiceOperationKey,
	BillingServiceRateCardStatus,
} from "../../schema/billing-service-credits";
import type {
	BillingProviderCostQuality,
	BillingProviderUsageKind,
	BillingProviderUsageUnit,
	BillingReservationStatus,
	BillingUsageQuality,
	BillingUsageQuarantineReason,
	BillingUsageSource,
} from "../../schema/billing-usage";
import { organizations } from "./access";
import { tediCallCosts, tedis } from "./tedis";
import type { CreditFxRate } from "@tedix/api-contract/schemas/billing";
import type {
	HistoricalDecisionEvent,
	HistoricalExposure,
} from "@tedix/api-contract/schemas/billing-historical-exposure";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	doublePrecision,
	foreignKey,
	index,
	jsonb,
	pgSequence,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

/** Ids for rebuilt billing_cost_rollups rows. */
export const billingCostRollupsIdSeq = pgSequence(
	"billing_cost_rollups_id_seq",
);
export const apiKeyUsageReceipts = pgTable(
	"api_key_usage_receipts",
	{
		id: text("id").primaryKey(),
		batchId: text("batch_id").notNull(),
		observedAt: text("observed_at").notNull(),
	},
	(t) => [
		index("idx_api_key_usage_receipts_batch").on(t.batchId),
		index("idx_api_key_usage_receipts_observed_at").on(t.observedAt),
	],
);
/** One storage counter per source, so unrelated writes do not share a row lock. */
export const billingMeterStorage = pgTable(
	"billing_meter_storage",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		source: text("source").notNull(),
		bytes: bigint("bytes", { mode: "number" }).notNull(),
	},
	(t) => [primaryKey({ columns: [t.organizationId, t.source] })],
);

/** Automatic submissions grouped by the hour prefix of their stored timestamp. */
export const billingMeterBackgroundHours = pgTable(
	"billing_meter_background_hours",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		hour: text("hour").notNull(),
		starts: bigint("starts", { mode: "number" }).notNull(),
	},
	(t) => [primaryKey({ columns: [t.organizationId, t.hour] })],
);

export const billingAccounts = pgTable(
	"billing_accounts",
	{
		organizationId: text("organization_id").primaryKey(),
		planVersionId: text("plan_version_id").notNull(),
		status: text("status")
			.$type<BillingAccountStatus>()
			.notNull()
			.default("trial"),
		billingMode: text("billing_mode")
			.$type<BillingMode>()
			.notNull()
			.default("trial"),
		stripeEnvironment: text("stripe_environment").$type<"test" | "live">(),
		stripeCustomerId: text("stripe_customer_id"),
		stripeSubscriptionId: text("stripe_subscription_id"),
		stripeCancelAtPeriodEnd: boolean("stripe_cancel_at_period_end"),
		stripeWebhookCustomerKey: text("stripe_webhook_customer_key"),
		stripeWebhookEventCreatedAt: bigint("stripe_webhook_event_created_at", {
			mode: "number",
		}),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		overageEnabled: boolean("overage_enabled").notNull().default(false),
		hardSpendLimitMicros: bigint("hard_spend_limit_micros", { mode: "number" }),
		includedCreditsOverride: bigint("included_credits_override", {
			mode: "number",
		}),
		defaultMemberCapCredits: bigint("default_member_cap_credits", {
			mode: "number",
		}),
		entitlementVersion: bigint("entitlement_version", { mode: "number" })
			.notNull()
			.default(1),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_billing_account_status").on(t.status, t.periodEnd),
		index("idx_billing_account_stripe_environment").on(t.stripeEnvironment),
		uniqueIndex("uniq_billing_account_stripe_customer")
			.on(t.stripeEnvironment, t.stripeCustomerId)
			.where(sql`(stripe_customer_id IS NOT NULL)`),
		uniqueIndex("uniq_billing_account_stripe_subscription")
			.on(t.stripeEnvironment, t.stripeSubscriptionId)
			.where(sql`(stripe_subscription_id IS NOT NULL)`),
		index("idx_billing_account_plan").on(t.planVersionId),
		foreignKey({
			name: "billing_accounts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_accounts_plan_version_id_billing_plan_versions_id_fk",
			columns: [t.planVersionId],
			foreignColumns: [billingPlanVersions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const billingCallCostArchiveOutbox = pgTable(
	"billing_call_cost_archive_outbox",
	{
		callId: text("call_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
	},
	(t) => [
		index("idx_billing_call_cost_archive_org_call").on(
			t.organizationId,
			t.callId,
		),
		foreignKey({
			name: "billing_call_cost_archive_outbox_call_id_tedi_call_costs_id_fk",
			columns: [t.callId],
			foreignColumns: [tediCallCosts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_call_cost_archive_outbox_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingCloudflareDailyCosts = pgTable(
	"billing_cloudflare_daily_costs",
	{
		accountId: text("account_id").notNull(),
		service: text("service").notNull(),
		day: text("day").notNull(),
		costMicros: bigint("cost_micros", { mode: "number" }).notNull(),
		consumedQuantity: doublePrecision("consumed_quantity"),
		consumedUnit: text("consumed_unit"),
		fetchedAt: text("fetched_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.accountId, t.service, t.day] }),
		index("idx_cloudflare_daily_cost_day").on(t.day),
	],
);
export const billingCostRollups = pgTable(
	"billing_cost_rollups",
	{
		id: bigint("id", { mode: "number" }).primaryKey(),
		organizationId: text("organization_id").notNull(),
		day: text("day").notNull(),
		tediId: text("tedi_id"),
		sessionType: text("session_type").notNull(),
		source: text("source").notNull(),
		model: text("model").notNull(),
		provider: text("provider"),
		providerResource: text("provider_resource"),
		providerBaseUrl: text("provider_base_url"),
		deployment: text("deployment"),
		costBasis: text("cost_basis").notNull(),
		success: boolean("success").notNull(),
		inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
		outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
		cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull(),
		cacheWriteTokens: bigint("cache_write_tokens", {
			mode: "number",
		}).notNull(),
		totalTokens: bigint("total_tokens", { mode: "number" }).notNull(),
		estimatedCostUsd: doublePrecision("estimated_cost_usd").notNull(),
		callCount: bigint("call_count", { mode: "number" }).notNull(),
		pricedCallCount: bigint("priced_call_count", { mode: "number" }).notNull(),
		unpricedTokens: bigint("unpriced_tokens", { mode: "number" }).notNull(),
		reviewedCallCount: bigint("reviewed_call_count", {
			mode: "number",
		}).notNull(),
		reviewedTokens: bigint("reviewed_tokens", { mode: "number" }).notNull(),
		reviewedCostMicros: bigint("reviewed_cost_micros", {
			mode: "number",
		}).notNull(),
		retiredCallCount: bigint("retired_call_count", {
			mode: "number",
		}).notNull(),
		latestSnapshotAt: text("latest_snapshot_at").notNull(),
		latestCallId: text("latest_call_id").notNull(),
		stale: boolean("stale").notNull().default(false),
		computedAt: text("computed_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("idx_billing_cost_rollups_grain").on(
			t.organizationId,
			t.day,
			t.tediId,
			t.sessionType,
			t.source,
			t.model,
			t.provider,
			t.providerResource,
			t.providerBaseUrl,
			t.deployment,
			t.costBasis,
			t.success,
		),
		foreignKey({
			name: "billing_cost_rollups_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingCreditCaps = pgTable(
	"billing_credit_caps",
	{
		organizationId: text("organization_id").notNull(),
		subjectKind: text("subject_kind").notNull(),
		subjectKey: text("subject_key").notNull(),
		monthlyCapCredits: bigint("monthly_cap_credits", {
			mode: "number",
		}).notNull(),
		updatedBy: text("updated_by"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.subjectKind, t.subjectKey],
		}),
		foreignKey({
			name: "billing_credit_caps_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_billing_credit_cap_nonnegative",
			sql`(monthly_cap_credits >= 0)`,
		),
	],
);
export const billingCreditConsumptions = pgTable(
	"billing_credit_consumptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		userId: text("user_id"),
		kind: text("kind").notNull(),
		sourceRef: text("source_ref").notNull(),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		credits: bigint("credits", { mode: "number" }).notNull(),
		includedCredits: bigint("included_credits", { mode: "number" }).notNull(),
		topUpCredits: bigint("top_up_credits", { mode: "number" }).notNull(),
		paygCredits: bigint("payg_credits", { mode: "number" }).notNull(),
		paygChargeMicros: bigint("payg_charge_micros", {
			mode: "number",
		}).notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_billing_credit_consumption_source").on(
			t.kind,
			t.sourceRef,
		),
		index("idx_billing_credit_consumption_org_period").on(
			t.organizationId,
			t.periodStart,
		),
		index("idx_billing_credit_consumption_created").on(t.createdAt),
		foreignKey({
			name: "billing_credit_consumptions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_credit_consumptions_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		check(
			"chk_billing_credit_consumption_split",
			sql`((credits >= 0) AND (included_credits >= 0) AND (top_up_credits >= 0) AND (payg_credits >= 0) AND (((included_credits + top_up_credits) + payg_credits) = credits) AND (payg_charge_micros >= 0))`,
		),
	],
);
export const billingCreditMeterOutbox = pgTable(
	"billing_credit_meter_outbox",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		consumptionId: text("consumption_id").notNull(),
		stripeCustomerId: text("stripe_customer_id").notNull(),
		stripeEnvironment: text("stripe_environment").notNull(),
		eventName: text("event_name").notNull(),
		quantity: bigint("quantity", { mode: "number" }).notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		status: text("status").notNull().default("pending"),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(0),
		nextAttemptAt: text("next_attempt_at").notNull(),
		leaseExpiresAt: text("lease_expires_at"),
		stripeEventId: text("stripe_event_id"),
		lastError: text("last_error"),
		sentAt: text("sent_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_credit_meter_outbox_idempotency").on(
			t.idempotencyKey,
		),
		uniqueIndex("uniq_billing_credit_meter_outbox_consumption").on(
			t.consumptionId,
		),
		index("idx_billing_credit_meter_outbox_retry").on(
			t.stripeEnvironment,
			t.status,
			t.nextAttemptAt,
			t.leaseExpiresAt,
		),
		foreignKey({
			name: "billing_credit_meter_outbox_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_credit_meter_outbox_consumption_id_billing_credit_consu",
			columns: [t.consumptionId],
			foreignColumns: [billingCreditConsumptions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingCreditNoticeDeliveries = pgTable(
	"billing_credit_notice_deliveries",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		periodStart: text("period_start").notNull(),
		threshold: bigint("threshold", { mode: "number" }).notNull(),
		channel: text("channel").$type<CreditNoticeDeliveryChannel>().notNull(),
		subjectKey: text("subject_key").notNull().default(""),
		recipientUserId: text("recipient_user_id").notNull(),
		recipientEmail: text("recipient_email").notNull(),
		status: text("status")
			.$type<CreditNoticeDeliveryStatus>()
			.notNull()
			.default("pending"),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(0),
		nextAttemptAt: text("next_attempt_at").notNull(),
		leaseExpiresAt: text("lease_expires_at"),
		deliveryRef: text("delivery_ref"),
		lastError: text("last_error"),
		sentAt: text("sent_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_credit_notice_delivery").on(
			t.organizationId,
			t.periodStart,
			t.threshold,
			t.subjectKey,
			t.channel,
			t.recipientUserId,
		),
		index("idx_billing_credit_notice_delivery_retry").on(
			t.status,
			t.nextAttemptAt,
		),
		foreignKey({
			name: "billing_credit_notice_deliveries_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_billing_credit_notice_delivery_threshold",
			sql`(threshold = ANY (ARRAY[(80)::bigint, (100)::bigint]))`,
		),
	],
);
export const billingCreditNotices = pgTable(
	"billing_credit_notices",
	{
		organizationId: text("organization_id").notNull(),
		periodStart: text("period_start").notNull(),
		threshold: bigint("threshold", { mode: "number" }).notNull(),
		reachedAt: text("reached_at").notNull(),
		deliveriesPlannedAt: text("deliveries_planned_at"),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.periodStart, t.threshold],
		}),
		foreignKey({
			name: "billing_credit_notices_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_billing_credit_notice_threshold",
			sql`(threshold = ANY (ARRAY[(80)::bigint, (100)::bigint]))`,
		),
		index("idx_billing_credit_notices_unplanned")
			.on(t.reachedAt)
			.where(sql`(deliveries_planned_at IS NULL)`),
	],
);
export const billingCreditTopUps = pgTable(
	"billing_credit_top_ups",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		credits: bigint("credits", { mode: "number" }).notNull(),
		consumedCredits: bigint("consumed_credits", { mode: "number" })
			.notNull()
			.default(0),
		sourceType: text("source_type").notNull(),
		sourceRef: text("source_ref"),
		packVersionId: text("pack_version_id"),
		idempotencyKey: text("idempotency_key").notNull(),
		expiresAt: text("expires_at").notNull(),
		metadata: jsonb("metadata").notNull().default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_credit_top_up_idempotency").on(t.idempotencyKey),
		index("idx_billing_credit_top_up_org_expiry").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "billing_credit_top_ups_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_credit_top_ups_pack_version_id_billing_top_up_pack_vers",
			columns: [t.packVersionId],
			foreignColumns: [billingTopUpPackVersions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		check(
			"chk_billing_credit_top_up_amounts",
			sql`((credits > 0) AND (consumed_credits >= 0) AND (consumed_credits <= credits))`,
		),
	],
);
export const billingCreditUsageTotals = pgTable(
	"billing_credit_usage_totals",
	{
		organizationId: text("organization_id").notNull(),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		subjectKind: text("subject_kind")
			.$type<BillingCreditSubjectKind>()
			.notNull(),
		subjectKey: text("subject_key").notNull(),
		aiCredits: bigint("ai_credits", { mode: "number" }).notNull().default(0),
		codeRunCredits: bigint("code_run_credits", { mode: "number" })
			.notNull()
			.default(0),
		serviceCredits: bigint("service_credits", { mode: "number" })
			.notNull()
			.default(0),
		includedCredits: bigint("included_credits", { mode: "number" })
			.notNull()
			.default(0),
		topUpCredits: bigint("top_up_credits", { mode: "number" })
			.notNull()
			.default(0),
		paygCredits: bigint("payg_credits", { mode: "number" })
			.notNull()
			.default(0),
		paygChargeMicros: bigint("payg_charge_micros", { mode: "number" })
			.notNull()
			.default(0),
		// Only the organization row carries the cutoff for this period.
		usageResetThroughMs: bigint("usage_reset_through_ms", { mode: "number" }),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.periodStart, t.subjectKind, t.subjectKey],
		}),
		foreignKey({
			name: "billing_credit_usage_totals_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingGatewayReconciliations = pgTable(
	"billing_gateway_reconciliations",
	{
		id: text("id").primaryKey(),
		day: text("day").notNull(),
		gatewayId: text("gateway_id").notNull(),
		provider: text("provider").notNull(),
		model: text("model").notNull().default(""),
		ledgerCostMicros: bigint("ledger_cost_micros", {
			mode: "number",
		}).notNull(),
		gatewayCostMicros: bigint("gateway_cost_micros", {
			mode: "number",
		}).notNull(),
		differenceMicros: bigint("difference_micros", { mode: "number" }).notNull(),
		ledgerRowCount: bigint("ledger_row_count", { mode: "number" })
			.notNull()
			.default(0),
		gatewayRequestCount: bigint("gateway_request_count", { mode: "number" })
			.notNull()
			.default(0),
		coverage: jsonb("coverage").$type<GatewayReconciliationCoverage>(),
		status: text("status")
			.$type<BillingGatewayReconciliationStatus>()
			.notNull(),
		computedAt: text("computed_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_gateway_reconciliation").on(
			t.day,
			t.gatewayId,
			t.provider,
			t.model,
		),
		index("idx_billing_gateway_reconciliation_status").on(t.status, t.day),
	],
);
export const billingHistoricalDecisions = pgTable(
	"billing_historical_decisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		kind: text("kind").$type<"decision" | "revocation">().notNull(),
		decisionId: text("decision_id"),
		operationId: text("operation_id").notNull(),
		requestHash: text("request_hash").notNull(),
		payload: jsonb("payload").$type<HistoricalDecisionEvent>().notNull(),
		recordedBy: text("recorded_by").notNull(),
		recordedUserId: text("recorded_user_id").notNull(),
		recordedAt: text("recorded_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_historical_decision_revision").on(
			t.organizationId,
			t.tediId,
			t.revision,
		),
		uniqueIndex("uniq_historical_decision_operation").on(
			t.organizationId,
			t.tediId,
			t.operationId,
		),
		check(
			"historical_decision_kind",
			sql`((revision > 0) AND (((kind = 'decision'::text) AND (decision_id IS NULL)) OR ((kind = 'revocation'::text) AND (decision_id IS NOT NULL))))`,
		),
	],
);
export const billingHistoricalExposures = pgTable(
	"billing_historical_exposures",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id").notNull(),
		objectId: text("object_id").notNull(),
		objectName: text("object_name").notNull(),
		generation: bigint("generation", { mode: "number" }).notNull(),
		snapshotId: text("snapshot_id").notNull(),
		sourceHash: text("source_hash").notNull(),
		operationId: text("operation_id").notNull(),
		requestHash: text("request_hash").notNull(),
		exposure: text("exposure").$type<"UNKNOWN">().notNull(),
		payload: jsonb("payload").$type<HistoricalExposure>().notNull(),
		observedBy: text("observed_by").notNull(),
		observedUserId: text("observed_user_id").notNull(),
		observedAt: text("observed_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_historical_exposure_operation").on(
			t.organizationId,
			t.tediId,
			t.operationId,
		),
		uniqueIndex("uniq_historical_exposure_source").on(
			t.organizationId,
			t.tediId,
			t.objectId,
			t.generation,
			t.snapshotId,
		),
		check(
			"historical_exposure_unknown",
			sql`((exposure = 'UNKNOWN'::text) AND (generation > 0))`,
		),
	],
);
export const billingInferencePolicies = pgTable(
	"billing_inference_policies",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		scope: text("scope").$type<BillingInferencePolicyScope>().notNull(),
		subjectKey: text("subject_key").notNull(),
		tediId: text("tedi_id"),
		allowedModelTiers: jsonb("allowed_model_tiers").$type<
			Array<"economy" | "balanced" | "frontier">
		>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_inference_policy_subject").on(
			t.organizationId,
			t.scope,
			t.subjectKey,
		),
		index("idx_billing_inference_policy_tedi").on(t.tediId),
		foreignKey({
			name: "billing_inference_policies_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_inference_policies_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_billing_inference_policy_subject",
			sql`(((scope = 'organization'::text) AND (subject_key = 'organization'::text) AND (tedi_id IS NULL)) OR ((scope = 'tedi'::text) AND (subject_key = tedi_id) AND (tedi_id IS NOT NULL)))`,
		),
	],
);
export const billingMemberCreditNotices = pgTable(
	"billing_member_credit_notices",
	{
		organizationId: text("organization_id").notNull(),
		periodStart: text("period_start").notNull(),
		userId: text("user_id").notNull(),
		threshold: bigint("threshold", { mode: "number" }).notNull(),
		reachedAt: text("reached_at").notNull(),
		deliveriesPlannedAt: text("deliveries_planned_at"),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.periodStart, t.userId, t.threshold],
		}),
		foreignKey({
			name: "billing_member_credit_notices_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_billing_member_credit_notice_threshold",
			sql`(threshold = ANY (ARRAY[(80)::bigint, (100)::bigint]))`,
		),
		index("idx_billing_member_credit_notices_unplanned")
			.on(t.reachedAt)
			.where(sql`(deliveries_planned_at IS NULL)`),
	],
);
export const billingMemberCreditTopUps = pgTable(
	"billing_member_credit_top_ups",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		periodStart: text("period_start").notNull(),
		userId: text("user_id").notNull(),
		credits: bigint("credits", { mode: "number" }).notNull(),
		grantedBy: text("granted_by").notNull(),
		reason: text("reason"),
		idempotencyKey: text("idempotency_key").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_member_credit_top_up_idempotency").on(
			t.idempotencyKey,
		),
		index("idx_billing_member_credit_top_up_member").on(
			t.organizationId,
			t.periodStart,
			t.userId,
		),
		foreignKey({
			name: "billing_member_credit_top_ups_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check("chk_billing_member_credit_top_up_credits", sql`(credits > 0)`),
	],
);
export const billingPlanVersions = pgTable(
	"billing_plan_versions",
	{
		id: text("id").primaryKey(),
		planKey: text("plan_key").$type<BillingPlanKey>().notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status")
			.$type<BillingPlanStatus>()
			.notNull()
			.default("draft"),
		name: text("name").notNull(),
		currency: text("currency").notNull().default("usd"),
		monthlyPriceMicros: bigint("monthly_price_micros", { mode: "number" })
			.notNull()
			.default(0),
		annualPriceMicros: bigint("annual_price_micros", { mode: "number" })
			.notNull()
			.default(0),
		includedMonthlyCredits: bigint("included_monthly_credits", {
			mode: "number",
		})
			.notNull()
			.default(0),
		creditFx: jsonb("credit_fx").$type<CreditFxRate>(),
		maxTedis: bigint("max_tedis", { mode: "number" }).notNull(),
		maxCronJobsPerTedi: bigint("max_cron_jobs_per_tedi", {
			mode: "number",
		}).notNull(),
		maxIterationsPerTask: bigint("max_iterations_per_task", {
			mode: "number",
		}).notNull(),
		allowOverage: boolean("allow_overage").notNull().default(false),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		effectiveAt: text("effective_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_plan_key_version").on(t.planKey, t.version),
		index("idx_billing_plan_active").on(t.planKey, t.status, t.effectiveAt),
	],
);
export const billingProviderCostEvidenceVersions = pgTable(
	"billing_provider_cost_evidence_versions",
	{
		id: text("id").primaryKey(),
		originalOrgId: text("original_org_id").notNull(),
		sourceGatewayId: text("source_gateway_id").notNull(),
		gatewayLogId: text("gateway_log_id").notNull(),
		sourceCallId: text("source_call_id").notNull(),
		scopeDigest: text("scope_digest").notNull(),
		originalSourceDigest: text("original_source_digest").notNull(),
		occurredAt: text("occurred_at").notNull(),
		recordedAt: text("recorded_at").notNull(),
		provider: text("provider").notNull(),
		nativeModel: text("native_model").notNull(),
		nativeFactsReceiptDigest: text("native_facts_receipt_digest").notNull(),
		basisFactsDigest: text("basis_facts_digest").notNull(),
		financialManifestDigest: text("financial_manifest_digest").notNull(),
		financialWorkId: text("financial_work_id").notNull(),
		financialSpecRevision: text("financial_spec_revision").notNull(),
		approvalProposalId: text("approval_proposal_id").notNull(),
		approvalDecisionId: text("approval_decision_id").notNull(),
		attemptId: text("attempt_id").notNull(),
		admissionId: text("admission_id").notNull(),
		createdByActorType: text("created_by_actor_type").notNull(),
		createdByActorId: text("created_by_actor_id").notNull(),
		createdBySessionId: text("created_by_session_id").notNull(),
		idempotencyDigest: text("idempotency_digest").notNull(),
		payloadDigest: text("payload_digest").notNull(),
		originalTediId: text("original_tedi_id"),
		originalRunId: text("original_run_id"),
		originalWorkId: text("original_work_id"),
		originalExecutionId: text("original_execution_id"),
		originalReservationId: text("original_reservation_id"),
		rateCertificateDigest: text("rate_certificate_digest"),
		reportedCostDecimal: text("reported_cost_decimal"),
		reportedReporter: text("reported_reporter"),
		supersedesEvidenceVersionId: text("supersedes_evidence_version_id"),
		originalSourceSnapshot: jsonb("original_source_snapshot")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["originalSourceSnapshot"]
				>
			>()
			.notNull(),
		deploymentScope: jsonb("deployment_scope")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["deploymentScope"]
				>
			>()
			.notNull(),
		rateCertificateSnapshot: jsonb("rate_certificate_snapshot").$type<
			NonNullable<
				(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["rateCertificateSnapshot"]
			>
		>(),
		reportedEstimateSnapshot: jsonb("reported_estimate_snapshot").$type<
			NonNullable<
				(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["reportedEstimateSnapshot"]
			>
		>(),
		financialManifestSnapshot: jsonb("financial_manifest_snapshot")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["financialManifestSnapshot"]
				>
			>()
			.notNull(),
		approvalDecisionSnapshot: jsonb("approval_decision_snapshot")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["approvalDecisionSnapshot"]
				>
			>()
			.notNull(),
		originalSourceVersion: bigint("original_source_version", {
			mode: "number",
		}).notNull(),
		inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
		outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
		cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull(),
		cacheWriteTokens: bigint("cache_write_tokens", {
			mode: "number",
		}).notNull(),
		providerEstimatedCostMicros: bigint("provider_estimated_cost_micros", {
			mode: "number",
		}).notNull(),
		financialWorkVersion: bigint("financial_work_version", {
			mode: "number",
		}).notNull(),
		inputPriceMicrosPerMillion: bigint("input_price_micros_per_million", {
			mode: "number",
		}),
		outputPriceMicrosPerMillion: bigint("output_price_micros_per_million", {
			mode: "number",
		}),
		cacheReadPriceMicrosPerMillion: bigint(
			"cache_read_price_micros_per_million",
			{ mode: "number" },
		),
		cacheWritePriceMicrosPerMillion: bigint(
			"cache_write_price_micros_per_million",
			{ mode: "number" },
		),
		nativeUsageKnown: boolean("native_usage_known").notNull(),
		kind: text("kind")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["kind"]
				>
			>()
			.notNull(),
		currency: text("currency")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["currency"]
				>
			>()
			.notNull(),
		pricingBasis: text("pricing_basis")
			.$type<
				NonNullable<
					(typeof d1BillingProviderCostEvidenceVersions.$inferSelect)["pricingBasis"]
				>
			>()
			.notNull(),
	},
	(t) => [
		uniqueIndex("uniq_provider_cost_evidence_idempotency").on(
			t.idempotencyDigest,
		),
		index("idx_provider_cost_evidence_org_time_source").on(
			t.originalOrgId,
			t.occurredAt,
			t.sourceCallId,
		),
		uniqueIndex("uniq_provider_cost_evidence_child")
			.on(t.supersedesEvidenceVersionId)
			.where(sql`(supersedes_evidence_version_id IS NOT NULL)`),
		uniqueIndex("uniq_provider_cost_evidence_original_root")
			.on(t.originalOrgId, t.sourceGatewayId, t.gatewayLogId, t.sourceCallId)
			.where(sql`(supersedes_evidence_version_id IS NULL)`),
		check(
			"chk_provider_cost_evidence_known_safe",
			sql`(native_usage_known AND (kind = 'provider_estimate'::text) AND (currency = 'USD'::text) AND (length(original_org_id) > 0) AND (length(source_gateway_id) > 0) AND (length(gateway_log_id) > 0) AND (length(source_call_id) > 0) AND (length(scope_digest) = 64) AND (length(basis_facts_digest) = 64) AND ((original_source_version >= 1) AND (original_source_version <= '9007199254740991'::bigint)) AND ((input_tokens >= 0) AND (input_tokens <= '9007199254740991'::bigint)) AND ((output_tokens >= 0) AND (output_tokens <= '9007199254740991'::bigint)) AND ((cache_read_tokens >= 0) AND (cache_read_tokens <= '9007199254740991'::bigint)) AND ((cache_write_tokens >= 0) AND (cache_write_tokens <= '9007199254740991'::bigint)) AND ((provider_estimated_cost_micros >= 0) AND (provider_estimated_cost_micros <= '9007199254740991'::bigint)) AND ((financial_work_version >= 1) AND (financial_work_version <= '9007199254740991'::bigint)) AND (cache_read_tokens <= (input_tokens - cache_write_tokens)) AND (((pricing_basis = 'rate_estimated'::text) AND (rate_certificate_digest IS NOT NULL) AND (rate_certificate_snapshot IS NOT NULL) AND (input_price_micros_per_million IS NOT NULL) AND (output_price_micros_per_million IS NOT NULL) AND (cache_read_price_micros_per_million IS NOT NULL) AND (cache_write_price_micros_per_million IS NOT NULL) AND ((input_price_micros_per_million >= 0) AND (input_price_micros_per_million <= '9007199254740991'::bigint)) AND ((output_price_micros_per_million >= 0) AND (output_price_micros_per_million <= '9007199254740991'::bigint)) AND ((cache_read_price_micros_per_million >= 0) AND (cache_read_price_micros_per_million <= '9007199254740991'::bigint)) AND ((cache_write_price_micros_per_million >= 0) AND (cache_write_price_micros_per_million <= '9007199254740991'::bigint)) AND (reported_estimate_snapshot IS NULL) AND (reported_cost_decimal IS NULL) AND (reported_reporter IS NULL)) OR ((pricing_basis = 'reported_estimate'::text) AND (rate_certificate_digest IS NULL) AND (rate_certificate_snapshot IS NULL) AND (input_price_micros_per_million IS NULL) AND (output_price_micros_per_million IS NULL) AND (cache_read_price_micros_per_million IS NULL) AND (cache_write_price_micros_per_million IS NULL) AND (reported_estimate_snapshot IS NOT NULL) AND (reported_cost_decimal IS NOT NULL) AND (reported_reporter IS NOT NULL) AND (reported_reporter = 'cloudflare_ai_gateway'::text) AND ((length(reported_cost_decimal) >= 1) AND (length(reported_cost_decimal) <= 36)))))`,
		),
	],
);
export const billingProviderReconciliations = pgTable(
	"billing_provider_reconciliations",
	{
		id: text("id").primaryKey(),
		provider: text("provider").notNull(),
		providerResource: text("provider_resource").notNull().default(""),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		ledgerCostMicros: bigint("ledger_cost_micros", {
			mode: "number",
		}).notNull(),
		providerCostMicros: bigint("provider_cost_micros", {
			mode: "number",
		}).notNull(),
		varianceMicros: bigint("variance_micros", { mode: "number" }).notNull(),
		usageRowCount: bigint("usage_row_count", { mode: "number" })
			.notNull()
			.default(0),
		status: text("status")
			.$type<BillingReconciliationStatus>()
			.notNull()
			.default("pending"),
		evidenceRef: text("evidence_ref"),
		reconciledBy: text("reconciled_by"),
		reconciledAt: text("reconciled_at"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_provider_reconciliation").on(
			t.provider,
			t.providerResource,
			t.periodStart,
			t.periodEnd,
		),
		index("idx_billing_provider_reconciliation_status").on(
			t.status,
			t.periodEnd,
		),
	],
);
export const billingProviderUsage = pgTable(
	"billing_provider_usage",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id"),
		tediId: text("tedi_id"),
		reservationId: text("reservation_id"),
		gatewayLogId: text("gateway_log_id"),
		providerUsageId: text("provider_usage_id"),
		provider: text("provider").notNull(),
		model: text("model").notNull(),
		usageKind: text("usage_kind").$type<BillingProviderUsageKind>().notNull(),
		unit: text("unit").$type<BillingProviderUsageUnit>().notNull(),
		quantity: bigint("quantity", { mode: "number" }).notNull(),
		providerCostMicros: bigint("provider_cost_micros", { mode: "number" })
			.notNull()
			.default(0),
		providerCostQuality: text("provider_cost_quality")
			.$type<BillingProviderCostQuality>()
			.notNull()
			.default("estimated"),
		customerMeteringReady: boolean("customer_metering_ready")
			.notNull()
			.default(false),
		occurredAt: text("occurred_at").notNull(),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_billing_provider_usage_org_occurred").on(
			t.organizationId,
			t.occurredAt,
		),
		index("idx_billing_provider_usage_kind_occurred").on(
			t.usageKind,
			t.occurredAt,
		),
		uniqueIndex("uniq_billing_provider_usage_gateway_log")
			.on(t.gatewayLogId)
			.where(sql`(gateway_log_id IS NOT NULL)`),
		uniqueIndex("uniq_billing_provider_usage_provider_id")
			.on(t.providerUsageId)
			.where(sql`(provider_usage_id IS NOT NULL)`),
	],
);
export const billingServiceCreditControls = pgTable(
	"billing_service_credit_controls",
	{
		organizationId: text("organization_id").notNull(),
		serviceKey: text("service_key").$type<BillingServiceKey>().notNull(),
		enabled: boolean("enabled").notNull().default(true),
		monthlyCreditLimit: bigint("monthly_credit_limit", { mode: "number" }),
		perTediMonthlyLimit: bigint("per_tedi_monthly_limit", { mode: "number" }),
		monthlyProviderCostLimitMicros: bigint(
			"monthly_provider_cost_limit_micros",
			{ mode: "number" },
		),
		updatedBy: text("updated_by"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_service_credit_control").on(
			t.organizationId,
			t.serviceKey,
		),
		foreignKey({
			name: "billing_service_credit_controls_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingServiceCreditReservations = pgTable(
	"billing_service_credit_reservations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		planVersionId: text("plan_version_id").notNull(),
		rateCardId: text("rate_card_id").notNull(),
		tediId: text("tedi_id"),
		userId: text("user_id"),
		serviceKey: text("service_key").$type<BillingServiceKey>().notNull(),
		operationKey: text("operation_key")
			.$type<BillingServiceOperationKey>()
			.notNull(),
		status: text("status")
			.$type<BillingServiceCreditReservationStatus>()
			.notNull()
			.default("reserved"),
		creditsReserved: bigint("credits_reserved", { mode: "number" }).notNull(),
		customerValueMicros: bigint("customer_value_micros", {
			mode: "number",
		}).notNull(),
		providerCostCeilingMicros: bigint("provider_cost_ceiling_micros", {
			mode: "number",
		}).notNull(),
		actualProviderCostMicros: bigint("actual_provider_cost_micros", {
			mode: "number",
		}),
		providerUsageId: text("provider_usage_id"),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		rejectionCode: text("rejection_code"),
		expiresAt: text("expires_at").notNull(),
		settledAt: text("settled_at"),
		releasedAt: text("released_at"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_service_reservation_idempotency").on(
			t.idempotencyKey,
		),
		uniqueIndex("uniq_billing_service_reservation_provider_usage")
			.on(t.providerUsageId)
			.where(sql`${t.providerUsageId} IS NOT NULL`),
		index("idx_billing_service_reservation_org_status").on(
			t.organizationId,
			t.serviceKey,
			t.status,
			t.expiresAt,
		),
		index("idx_billing_service_reservation_tedi_period").on(
			t.tediId,
			t.serviceKey,
			t.periodStart,
		),
		foreignKey({
			name: "billing_service_credit_reservations_organization_id_organizatio",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_service_credit_reservations_plan_version_id_billing_pla",
			columns: [t.planVersionId],
			foreignColumns: [billingPlanVersions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_service_credit_reservations_rate_card_id_billing_servic",
			columns: [t.rateCardId],
			foreignColumns: [billingServiceRateCards.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_service_credit_reservations_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const billingServiceRateCards = pgTable(
	"billing_service_rate_cards",
	{
		id: text("id").primaryKey(),
		serviceKey: text("service_key").$type<BillingServiceKey>().notNull(),
		operationKey: text("operation_key")
			.$type<BillingServiceOperationKey>()
			.notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status")
			.$type<BillingServiceRateCardStatus>()
			.notNull()
			.default("draft"),
		provider: text("provider").notNull(),
		creditCost: bigint("credit_cost", { mode: "number" }).notNull(),
		customerValueMicros: bigint("customer_value_micros", {
			mode: "number",
		}).notNull(),
		providerCostCeilingMicros: bigint("provider_cost_ceiling_micros", {
			mode: "number",
		}).notNull(),
		effectiveAt: text("effective_at").notNull(),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_service_rate_card_version").on(
			t.serviceKey,
			t.operationKey,
			t.version,
		),
		index("idx_billing_service_rate_card_active").on(
			t.serviceKey,
			t.operationKey,
			t.status,
			t.effectiveAt,
		),
	],
);
export const billingSettlementCursors = pgTable(
	"billing_settlement_cursors",
	{
		name: text("name").primaryKey(),
		afterRowid: bigint("after_rowid", { mode: "number" }).notNull(),
		fullSweepAt: text("full_sweep_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [],
);
export const billingTopUpPackVersions = pgTable(
	"billing_top_up_pack_versions",
	{
		id: text("id").primaryKey(),
		packKey: text("pack_key").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status").notNull().default("draft"),
		name: text("name").notNull(),
		currency: text("currency").notNull().default("eur"),
		priceMicros: bigint("price_micros", { mode: "number" }).notNull(),
		credits: bigint("credits", { mode: "number" }).notNull(),
		validMonths: bigint("valid_months", { mode: "number" }).notNull(),
		stripeEnvironment: text("stripe_environment").notNull(),
		stripeLookupKey: text("stripe_lookup_key").notNull(),
		effectiveAt: text("effective_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_top_up_pack_version").on(
			t.packKey,
			t.version,
			t.stripeEnvironment,
		),
		uniqueIndex("uniq_billing_top_up_pack_lookup").on(
			t.stripeEnvironment,
			t.stripeLookupKey,
		),
		index("idx_billing_top_up_pack_active").on(
			t.stripeEnvironment,
			t.status,
			t.effectiveAt,
		),
		check(
			"chk_billing_top_up_pack_positive",
			sql`((price_micros > 0) AND (credits > 0) AND (valid_months > 0))`,
		),
	],
);
export const billingUsageCharges = pgTable(
	"billing_usage_charges",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		reservationId: text("reservation_id"),
		usagePeriodId: text("usage_period_id").notNull(),
		gatewayLogId: text("gateway_log_id"),
		providerUsageId: text("provider_usage_id"),
		provider: text("provider").notNull(),
		model: text("model").notNull(),
		source: text("source").$type<BillingUsageSource>().notNull(),
		inputTokens: bigint("input_tokens", { mode: "number" })
			.notNull()
			.default(0),
		outputTokens: bigint("output_tokens", { mode: "number" })
			.notNull()
			.default(0),
		includedTokensApplied: bigint("included_tokens_applied", { mode: "number" })
			.notNull()
			.default(0),
		meteredOverageTokens: bigint("metered_overage_tokens", { mode: "number" })
			.notNull()
			.default(0),
		providerCostMicros: bigint("provider_cost_micros", { mode: "number" })
			.notNull()
			.default(0),
		customerChargeMicros: bigint("customer_charge_micros", { mode: "number" })
			.notNull()
			.default(0),
		creditAppliedMicros: bigint("credit_applied_micros", { mode: "number" })
			.notNull()
			.default(0),
		credits: bigint("credits", { mode: "number" }).notNull().default(0),
		usageQuality: text("usage_quality")
			.$type<BillingUsageQuality>()
			.notNull()
			.default("gateway_reported"),
		providerCostQuality: text("provider_cost_quality")
			.$type<BillingProviderCostQuality>()
			.notNull()
			.default("estimated"),
		meteringReady: boolean("metering_ready").notNull().default(false),
		providerReconciledAt: text("provider_reconciled_at"),
		rateCardVersion: text("rate_card_version"),
		occurredAt: text("occurred_at").notNull(),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_charge_gateway_log")
			.on(t.gatewayLogId)
			.where(sql`${t.gatewayLogId} IS NOT NULL`),
		uniqueIndex("uniq_billing_charge_provider_usage")
			.on(t.providerUsageId)
			.where(sql`${t.providerUsageId} IS NOT NULL`),
		index("idx_billing_charge_org_occurred").on(t.organizationId, t.occurredAt),
		index("idx_billing_charge_monetary_eur")
			.on(t.organizationId, t.occurredAt)
			.where(
				sql`metadata #> '{monetaryQuote,schemaVersion}' = '1'::jsonb AND metadata #>> '{monetaryQuote,rateSnapshot,customerCurrency}' = 'EUR'`,
			),
		index("idx_billing_charge_created").on(t.createdAt),
		index("idx_billing_charge_reservation").on(t.reservationId),
		index("idx_billing_charge_org_run").on(
			t.organizationId,
			sql`(${t.metadata} #>> '{runId}'::text[])`,
		),
		foreignKey({
			name: "billing_usage_charges_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_charges_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_charges_reservation_id_billing_usage_reservations",
			columns: [t.reservationId],
			foreignColumns: [billingUsageReservations.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_charges_usage_period_id_billing_usage_periods_id_",
			columns: [t.usagePeriodId],
			foreignColumns: [billingUsagePeriods.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const billingUsagePeriods = pgTable(
	"billing_usage_periods",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		planVersionId: text("plan_version_id").notNull(),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		usedInputTokens: bigint("used_input_tokens", { mode: "number" })
			.notNull()
			.default(0),
		usedOutputTokens: bigint("used_output_tokens", { mode: "number" })
			.notNull()
			.default(0),
		providerCostMicros: bigint("provider_cost_micros", { mode: "number" })
			.notNull()
			.default(0),
		settlementVersion: bigint("settlement_version", { mode: "number" })
			.notNull()
			.default(0),
		lastSettlementId: text("last_settlement_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_usage_period").on(
			t.organizationId,
			t.periodStart,
			t.periodEnd,
		),
		index("idx_billing_usage_period_end").on(t.periodEnd),
		foreignKey({
			name: "billing_usage_periods_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_periods_plan_version_id_billing_plan_versions_id_",
			columns: [t.planVersionId],
			foreignColumns: [billingPlanVersions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const billingUsageQuarantines = pgTable(
	"billing_usage_quarantines",
	{
		id: text("id").primaryKey(),
		gatewayLogId: text("gateway_log_id").notNull(),
		organizationId: text("organization_id"),
		reason: text("reason").$type<BillingUsageQuarantineReason>().notNull(),
		sourceSnapshotAt: text("source_snapshot_at").notNull(),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_usage_quarantine_gateway_log").on(t.gatewayLogId),
		index("idx_billing_usage_quarantine_reason_created").on(
			t.reason,
			t.createdAt,
		),
		index("idx_billing_usage_quarantine_created").on(t.createdAt),
	],
);
export const billingUsageReservations = pgTable(
	"billing_usage_reservations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		planVersionId: text("plan_version_id").notNull(),
		tediId: text("tedi_id"),
		status: text("status")
			.$type<BillingReservationStatus>()
			.notNull()
			.default("reserved"),
		source: text("source").$type<BillingUsageSource>().notNull(),
		provider: text("provider").notNull(),
		model: text("model").notNull(),
		estimatedInputTokens: bigint("estimated_input_tokens", { mode: "number" })
			.notNull()
			.default(0),
		estimatedOutputTokens: bigint("estimated_output_tokens", { mode: "number" })
			.notNull()
			.default(0),
		estimatedChargeMicros: bigint("estimated_charge_micros", { mode: "number" })
			.notNull()
			.default(0),
		credits: bigint("credits", { mode: "number" }).notNull().default(0),
		userId: text("user_id"),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		runId: text("run_id"),
		traceId: text("trace_id"),
		idempotencyKey: text("idempotency_key").notNull(),
		rejectionCode: text("rejection_code"),
		expiresAt: text("expires_at").notNull(),
		settledAt: text("settled_at"),
		releasedAt: text("released_at"),
		metadata: jsonb("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_billing_reservation_idempotency").on(t.idempotencyKey),
		index("idx_billing_reservation_org_status").on(
			t.organizationId,
			t.status,
			t.expiresAt,
		),
		index("idx_billing_reservation_status_expiry").on(t.status, t.expiresAt),
		index("idx_billing_reservation_plan").on(t.planVersionId),
		index("idx_billing_reservation_tedi_created").on(t.tediId, t.createdAt),
		index("idx_billing_reservation_org_created").on(
			t.organizationId,
			t.createdAt,
		),
		index("idx_billing_reservation_newest").on(t.createdAt, t.id),
		index("idx_billing_reservation_org_run").on(t.organizationId, t.runId),
		foreignKey({
			name: "billing_usage_reservations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_reservations_plan_version_id_billing_plan_version",
			columns: [t.planVersionId],
			foreignColumns: [billingPlanVersions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
		foreignKey({
			name: "billing_usage_reservations_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const billingUsageResetGrants = pgTable(
	"billing_usage_reset_grants",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		grantedBy: text("granted_by").notNull(),
		grantedAt: text("granted_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		reason: text("reason"),
		usedAt: text("used_at"),
		usedBy: text("used_by"),
		resetId: text("reset_id"),
	},
	(t) => [
		index("idx_billing_usage_reset_grants_org").on(
			t.organizationId,
			t.expiresAt,
		),
		foreignKey({
			name: "billing_usage_reset_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const stripeWebhookEvents = pgTable(
	"stripe_webhook_events",
	{
		eventId: text("event_id").primaryKey(),
		eventType: text("event_type").notNull(),
		entityKey: text("entity_key").notNull(),
		eventCreatedAt: bigint("event_created_at", { mode: "number" }).notNull(),
		status: text("status")
			.$type<StripeWebhookEventStatus>()
			.notNull()
			.default("processing"),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(1),
		leaseExpiresAt: text("lease_expires_at"),
		outcome: text("outcome"),
		lastError: text("last_error"),
		processedAt: text("processed_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_stripe_webhook_entity_created").on(
			t.entityKey,
			t.eventCreatedAt,
		),
		index("idx_stripe_webhook_status_lease").on(t.status, t.leaseExpiresAt),
	],
);
