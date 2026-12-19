/**
 * Billing usage: reservations, monthly usage periods, customer charges,
 * quarantined usage, settlement cursors and provider usage evidence.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { tediCallCosts } from "./tedi-usage";
import { tedis } from "./tedis";
import { billingPlanVersions } from "./billing";

export const BILLING_RESERVATION_STATUSES = [
	"reserved",
	"settled",
	"released",
	"rejected",
	"expired",
] as const;
export type BillingReservationStatus =
	(typeof BILLING_RESERVATION_STATUSES)[number];

export const BILLING_USAGE_SOURCES = [
	"operator",
	"automation",
	"observer",
	"compaction",
	"kernel",
	"evaluation",
	"system",
	"gadget",
] as const;
export type BillingUsageSource = (typeof BILLING_USAGE_SOURCES)[number];

/**
 * True for every reservation: `created_at` is text and never null, and no text
 * sorts before the empty string. It is the WHERE of
 * idx_billing_reservation_newest and of the one read that uses it, word for
 * word. SQLite offers a partial index only to a query that states the index's
 * condition, so this keeps an index on the creation time alone away from
 * every other read of reservations, which all name an organization or a tedi.
 *
 * The unary plus stops SQLite from taking this as the start of the range it
 * walks. The read's own cutoff is then the only bound, so when no reservation
 * is recent enough the walk ends at once instead of crossing the whole index.
 */
export const anyBillingReservation = sql`+created_at >= ''`;

/** Pre-inference admission reservation. */
export const billingUsageReservations = sqliteTable(
	"billing_usage_reservations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		planVersionId: text("plan_version_id")
			.notNull()
			.references(() => billingPlanVersions.id),
		tediId: text("tedi_id").references(() => tedis.id, {
			onDelete: "set null",
		}),
		status: text("status", { enum: BILLING_RESERVATION_STATUSES })
			.notNull()
			.default("reserved"),
		source: text("source", { enum: BILLING_USAGE_SOURCES }).notNull(),
		provider: text("provider").notNull(),
		model: text("model").notNull(),
		estimatedInputTokens: integer("estimated_input_tokens")
			.notNull()
			.default(0),
		estimatedOutputTokens: integer("estimated_output_tokens")
			.notNull()
			.default(0),
		estimatedChargeMicros: integer("estimated_charge_micros")
			.notNull()
			.default(0),
		/** Credits held from the pool until the call settles. */
		credits: integer("credits").notNull().default(0),
		/** Member who started the work, for per-member monthly caps. */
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
		uniqueIndex("uniq_billing_reservation_idempotency").on(
			table.idempotencyKey,
		),
		index("idx_billing_reservation_org_status").on(
			table.organizationId,
			table.status,
			table.expiresAt,
		),
		index("idx_billing_reservation_status_expiry").on(
			table.status,
			table.expiresAt,
		),
		index("idx_billing_reservation_plan").on(table.planVersionId),
		index("idx_billing_reservation_tedi_created").on(
			table.tediId,
			table.createdAt,
		),
		// The daily organization gates read one UTC day of an organization's
		// reservations by created_at; without this they walked every status.
		index("idx_billing_reservation_org_created").on(
			table.organizationId,
			table.createdAt,
		),
		// The metering check asks for the newest reservation of all
		// organizations; without this it walked the whole table.
		index("idx_billing_reservation_newest")
			.on(table.createdAt, table.id)
			.where(anyBillingReservation),
		// Run spending reads charges by run; without this each read walked every
		// reservation of the organization.
		index("idx_billing_reservation_org_run").on(
			table.organizationId,
			table.runId,
		),
	],
);

/**
 * One usage period per org: token counts and provider cost of settled AI
 * calls, kept as cost evidence. Credits live in billing_credit_usage_totals.
 */
export const billingUsagePeriods = sqliteTable(
	"billing_usage_periods",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		planVersionId: text("plan_version_id")
			.notNull()
			.references(() => billingPlanVersions.id),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
		usedInputTokens: integer("used_input_tokens").notNull().default(0),
		usedOutputTokens: integer("used_output_tokens").notNull().default(0),
		providerCostMicros: integer("provider_cost_micros").notNull().default(0),
		/**
		 * Optimistic settlement fence. D1 batches are atomic, while this version
		 * prevents a pre-read calculation from applying after another settlement
		 * has already advanced the period.
		 */
		settlementVersion: integer("settlement_version").notNull().default(0),
		/** Unique marker paired with settlementVersion inside one D1 batch. */
		lastSettlementId: text("last_settlement_id"),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_usage_period").on(
			table.organizationId,
			table.periodStart,
			table.periodEnd,
		),
		index("idx_billing_usage_period_end").on(table.periodEnd),
	],
);

export const BILLING_USAGE_QUALITIES = [
	"estimated",
	"gateway_reported",
	"provider_reported",
] as const;
export type BillingUsageQuality = (typeof BILLING_USAGE_QUALITIES)[number];

export const BILLING_PROVIDER_COST_QUALITIES = [
	"estimated",
	"gateway_reported",
	"provider_reported",
	"provider_reconciled",
] as const;
export type BillingProviderCostQuality =
	(typeof BILLING_PROVIDER_COST_QUALITIES)[number];

/** Settled provider usage and its distinct customer billable result. */
export const billingUsageCharges = sqliteTable(
	"billing_usage_charges",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		tediId: text("tedi_id").references(() => tedis.id, {
			onDelete: "set null",
		}),
		reservationId: text("reservation_id").references(
			() => billingUsageReservations.id,
			{ onDelete: "set null" },
		),
		usagePeriodId: text("usage_period_id")
			.notNull()
			.references(() => billingUsagePeriods.id, { onDelete: "cascade" }),
		gatewayLogId: text("gateway_log_id"),
		providerUsageId: text("provider_usage_id"),
		provider: text("provider").notNull(),
		model: text("model").notNull(),
		source: text("source", { enum: BILLING_USAGE_SOURCES }).notNull(),
		inputTokens: integer("input_tokens").notNull().default(0),
		outputTokens: integer("output_tokens").notNull().default(0),
		includedTokensApplied: integer("included_tokens_applied")
			.notNull()
			.default(0),
		meteredOverageTokens: integer("metered_overage_tokens")
			.notNull()
			.default(0),
		providerCostMicros: integer("provider_cost_micros").notNull().default(0),
		customerChargeMicros: integer("customer_charge_micros")
			.notNull()
			.default(0),
		creditAppliedMicros: integer("credit_applied_micros").notNull().default(0),
		/** Credits drawn from the pool for this call, from its provider cost. */
		credits: integer("credits").notNull().default(0),
		usageQuality: text("usage_quality", { enum: BILLING_USAGE_QUALITIES })
			.notNull()
			.default("gateway_reported"),
		providerCostQuality: text("provider_cost_quality", {
			enum: BILLING_PROVIDER_COST_QUALITIES,
		})
			.notNull()
			.default("estimated"),
		meteringReady: integer("metering_ready", { mode: "boolean" })
			.notNull()
			.default(false),
		providerReconciledAt: text("provider_reconciled_at"),
		rateCardVersion: text("rate_card_version"),
		occurredAt: text("occurred_at").notNull(),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_charge_gateway_log")
			.on(table.gatewayLogId)
			.where(sql`${table.gatewayLogId} IS NOT NULL`),
		uniqueIndex("uniq_billing_charge_provider_usage")
			.on(table.providerUsageId)
			.where(sql`${table.providerUsageId} IS NOT NULL`),
		index("idx_billing_charge_org_occurred").on(
			table.organizationId,
			table.occurredAt,
		),
		// Only EUR monetary charges count toward monetary period spend; its
		// predicate must match monetaryPeriodSpendSql's json_extract terms.
		index("idx_billing_charge_monetary_eur")
			.on(table.organizationId, table.occurredAt)
			.where(
				sql`json_extract(metadata,'$.monetaryQuote.schemaVersion')=1 AND json_extract(metadata,'$.monetaryQuote.rateSnapshot.customerCurrency')='EUR'`,
			),
		index("idx_billing_charge_created").on(table.createdAt),
		index("idx_billing_charge_reservation").on(table.reservationId),
		index("idx_billing_charge_org_run").on(
			table.organizationId,
			sql`json_extract(${table.metadata}, '$.runId')`,
		),
	],
);

export const billingCallCostArchiveOutbox = sqliteTable(
	"billing_call_cost_archive_outbox",
	{
		callId: text("call_id")
			.primaryKey()
			.references(() => tediCallCosts.id, { onDelete: "cascade" }),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
	},
	(table) => [
		index("idx_billing_call_cost_archive_org_call").on(
			table.organizationId,
			table.callId,
		),
	],
);

export const BILLING_USAGE_QUARANTINE_REASONS = [
	"missing_reservation",
	"missing_billing_account",
	"missing_plan_version",
	"invalid_attribution",
	"unpriced_usage",
] as const;
export type BillingUsageQuarantineReason =
	(typeof BILLING_USAGE_QUARANTINE_REASONS)[number];

/**
 * Permanent classification for provider rows that cannot safely become a
 * customer charge. The source ledger remains intact; this table prevents a
 * poison row from retrying forever or starving current reserved usage.
 */
export const billingUsageQuarantines = sqliteTable(
	"billing_usage_quarantines",
	{
		id: text("id").primaryKey(),
		gatewayLogId: text("gateway_log_id").notNull(),
		organizationId: text("organization_id"),
		reason: text("reason", {
			enum: BILLING_USAGE_QUARANTINE_REASONS,
		}).notNull(),
		sourceSnapshotAt: text("source_snapshot_at").notNull(),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_usage_quarantine_gateway_log").on(
			table.gatewayLogId,
		),
		index("idx_billing_usage_quarantine_reason_created").on(
			table.reason,
			table.createdAt,
		),
		index("idx_billing_usage_quarantine_created").on(table.createdAt),
	],
);

/**
 * Settlement watermark over `tedi_call_costs` insertion order (rowid). The
 * frequent settlement tick reads only rows above `afterRowid`; a periodic full
 * sweep (`fullSweepAt`) re-checks the whole ledger for anything the watermark
 * skipped, so the cursor bounds cost without becoming a correctness boundary.
 */
export const billingSettlementCursors = sqliteTable(
	"billing_settlement_cursors",
	{
		name: text("name").primaryKey(),
		afterRowid: integer("after_rowid").notNull(),
		fullSweepAt: text("full_sweep_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
);

export const BILLING_PROVIDER_USAGE_KINDS = [
	"voice_stt",
	"voice_tts",
	"image_generation",
	"seo_data",
	"workstation_compute",
	"other",
] as const;
export type BillingProviderUsageKind =
	(typeof BILLING_PROVIDER_USAGE_KINDS)[number];

export const BILLING_PROVIDER_USAGE_UNITS = [
	"seconds",
	"characters",
	"images",
	"compute_seconds",
	"units",
] as const;
export type BillingProviderUsageUnit =
	(typeof BILLING_PROVIDER_USAGE_UNITS)[number];

/**
 * Non-token provider usage observation. It is deliberately separate from
 * customer charges: a row is cost/reconciliation evidence, never permission to
 * meter an unpriced provider-specific unit to a customer.
 */
export const billingProviderUsage = sqliteTable(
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
		usageKind: text("usage_kind", {
			enum: BILLING_PROVIDER_USAGE_KINDS,
		}).notNull(),
		unit: text("unit", { enum: BILLING_PROVIDER_USAGE_UNITS }).notNull(),
		quantity: integer("quantity").notNull(),
		providerCostMicros: integer("provider_cost_micros").notNull().default(0),
		providerCostQuality: text("provider_cost_quality", {
			enum: BILLING_PROVIDER_COST_QUALITIES,
		})
			.notNull()
			.default("estimated"),
		customerMeteringReady: integer("customer_metering_ready", {
			mode: "boolean",
		})
			.notNull()
			.default(false),
		occurredAt: text("occurred_at").notNull(),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_provider_usage_gateway_log")
			.on(table.gatewayLogId)
			.where(sql`${table.gatewayLogId} IS NOT NULL`),
		uniqueIndex("uniq_billing_provider_usage_provider_id")
			.on(table.providerUsageId)
			.where(sql`${table.providerUsageId} IS NOT NULL`),
		index("idx_billing_provider_usage_org_occurred").on(
			table.organizationId,
			table.occurredAt,
		),
		index("idx_billing_provider_usage_kind_occurred").on(
			table.usageKind,
			table.occurredAt,
		),
	],
);

export type BillingUsageReservation =
	typeof billingUsageReservations.$inferSelect;
export type NewBillingUsageReservation =
	typeof billingUsageReservations.$inferInsert;
export type BillingUsagePeriod = typeof billingUsagePeriods.$inferSelect;
export type NewBillingUsagePeriod = typeof billingUsagePeriods.$inferInsert;
export type BillingUsageQuarantine =
	typeof billingUsageQuarantines.$inferSelect;
export type NewBillingUsageQuarantine =
	typeof billingUsageQuarantines.$inferInsert;
export type BillingProviderUsage = typeof billingProviderUsage.$inferSelect;
export type NewBillingProviderUsage = typeof billingProviderUsage.$inferInsert;
export type BillingUsageCharge = typeof billingUsageCharges.$inferSelect;
export type NewBillingUsageCharge = typeof billingUsageCharges.$inferInsert;
