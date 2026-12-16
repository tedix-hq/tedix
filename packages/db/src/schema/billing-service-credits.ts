/**
 * Billing for metered services (SEO, web search): rate cards, per-organization
 * credit controls and service credit reservations.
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
import { tedis } from "./tedis";
import { billingPlanVersions } from "./billing";

export const BILLING_SERVICE_KEYS = ["seo", "web_search"] as const;
export type BillingServiceKey = (typeof BILLING_SERVICE_KEYS)[number];

export const BILLING_SERVICE_OPERATION_KEYS = [
	"research_keywords",
	"get_serp_results",
	"get_domain_overview",
	"get_backlinks_overview",
	"search",
] as const;
export type BillingServiceOperationKey =
	(typeof BILLING_SERVICE_OPERATION_KEYS)[number];

export const BILLING_SERVICE_RATE_CARD_STATUSES = [
	"draft",
	"active",
	"retired",
] as const;
export type BillingServiceRateCardStatus =
	(typeof BILLING_SERVICE_RATE_CARD_STATUSES)[number];

/**
 * Immutable customer-facing prices for non-token provider operations.
 *
 * One credit is a stable Tedix product unit. It is deliberately not derived
 * from provider cost: the provider can change without silently repricing an
 * already admitted tenant operation.
 */
export const billingServiceRateCards = sqliteTable(
	"billing_service_rate_cards",
	{
		id: text("id").primaryKey(),
		serviceKey: text("service_key", { enum: BILLING_SERVICE_KEYS }).notNull(),
		operationKey: text("operation_key", {
			enum: BILLING_SERVICE_OPERATION_KEYS,
		}).notNull(),
		version: integer("version").notNull(),
		status: text("status", {
			enum: BILLING_SERVICE_RATE_CARD_STATUSES,
		})
			.notNull()
			.default("draft"),
		provider: text("provider").notNull(),
		providerEndpoint: text("provider_endpoint").notNull(),
		creditCost: integer("credit_cost").notNull(),
		/** Display/accounting value of one consumed credit in USD micros. */
		customerValueMicros: integer("customer_value_micros").notNull(),
		/** Admission ceiling used to bound provider spend before the call. */
		providerCostCeilingMicros: integer(
			"provider_cost_ceiling_micros",
		).notNull(),
		effectiveAt: text("effective_at").notNull(),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		uniqueIndex("uniq_billing_service_rate_card_version").on(
			table.serviceKey,
			table.operationKey,
			table.version,
		),
		index("idx_billing_service_rate_card_active").on(
			table.serviceKey,
			table.operationKey,
			table.status,
			table.effectiveAt,
		),
	],
);

/**
 * Optional tenant-owned lower ceilings and kill switch. Null means inherit the
 * plan allowance. A control can reduce access but never mint credits.
 */
export const billingServiceCreditControls = sqliteTable(
	"billing_service_credit_controls",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		serviceKey: text("service_key", { enum: BILLING_SERVICE_KEYS }).notNull(),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		monthlyCreditLimit: integer("monthly_credit_limit"),
		perTediMonthlyLimit: integer("per_tedi_monthly_limit"),
		monthlyProviderCostLimitMicros: integer(
			"monthly_provider_cost_limit_micros",
		),
		updatedBy: text("updated_by"),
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
		uniqueIndex("uniq_billing_service_credit_control").on(
			table.organizationId,
			table.serviceKey,
		),
	],
);

export const BILLING_SERVICE_CREDIT_RESERVATION_STATUSES = [
	"reserved",
	"settled",
	"released",
	"expired",
	"rejected",
] as const;
export type BillingServiceCreditReservationStatus =
	(typeof BILLING_SERVICE_CREDIT_RESERVATION_STATUSES)[number];

/** Atomic pre-provider reservation pinned to plan and rate-card versions. */
export const billingServiceCreditReservations = sqliteTable(
	"billing_service_credit_reservations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		planVersionId: text("plan_version_id")
			.notNull()
			.references(() => billingPlanVersions.id),
		rateCardId: text("rate_card_id")
			.notNull()
			.references(() => billingServiceRateCards.id),
		tediId: text("tedi_id").references(() => tedis.id, {
			onDelete: "set null",
		}),
		/** Member who started the operation, for per-member monthly caps. */
		userId: text("user_id"),
		serviceKey: text("service_key", { enum: BILLING_SERVICE_KEYS }).notNull(),
		operationKey: text("operation_key", {
			enum: BILLING_SERVICE_OPERATION_KEYS,
		}).notNull(),
		status: text("status", {
			enum: BILLING_SERVICE_CREDIT_RESERVATION_STATUSES,
		})
			.notNull()
			.default("reserved"),
		creditsReserved: integer("credits_reserved").notNull(),
		customerValueMicros: integer("customer_value_micros").notNull(),
		providerCostCeilingMicros: integer(
			"provider_cost_ceiling_micros",
		).notNull(),
		actualProviderCostMicros: integer("actual_provider_cost_micros"),
		providerUsageId: text("provider_usage_id"),
		periodStart: text("period_start").notNull(),
		periodEnd: text("period_end").notNull(),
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
		uniqueIndex("uniq_billing_service_reservation_idempotency").on(
			table.idempotencyKey,
		),
		uniqueIndex("uniq_billing_service_reservation_provider_usage")
			.on(table.providerUsageId)
			.where(sql`${table.providerUsageId} IS NOT NULL`),
		index("idx_billing_service_reservation_org_status").on(
			table.organizationId,
			table.serviceKey,
			table.status,
			table.expiresAt,
		),
		index("idx_billing_service_reservation_tedi_period").on(
			table.tediId,
			table.serviceKey,
			table.periodStart,
		),
	],
);

export type BillingServiceRateCard =
	typeof billingServiceRateCards.$inferSelect;
export type NewBillingServiceRateCard =
	typeof billingServiceRateCards.$inferInsert;
export type BillingServiceCreditControl =
	typeof billingServiceCreditControls.$inferSelect;
export type NewBillingServiceCreditControl =
	typeof billingServiceCreditControls.$inferInsert;
export type BillingServiceCreditReservation =
	typeof billingServiceCreditReservations.$inferSelect;
export type NewBillingServiceCreditReservation =
	typeof billingServiceCreditReservations.$inferInsert;
