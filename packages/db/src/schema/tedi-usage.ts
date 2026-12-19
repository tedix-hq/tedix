import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { EmbeddedUsageAttribution } from "@tedix/api-contract/schemas/embedded-usage-attribution";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { tedis } from "./tedis";

/**
 * Immutable usage ledger for runtime billing.
 * Events can be emitted by runtime, reconciler, or billing normalizer jobs.
 */
export const tediUsageEvents = sqliteTable(
	"tedi_usage_events",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		eventType: text("event_type").notNull(), // runtime_active | runtime_idle | invocation | sync
		startedAt: text("started_at").notNull(),
		endedAt: text("ended_at"),
		durationMs: integer("duration_ms"),
		units: real("units"), // optional normalized usage units
		metadata: text("metadata", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_tedi_usage_events_window").on(table.tediId, table.startedAt),
		// Age probe for the retention move to the logs database.
		index("idx_tedi_usage_events_created").on(table.createdAt),
	],
);

export type TediUsageEvent = typeof tediUsageEvents.$inferSelect;
export type NewTediUsageEvent = typeof tediUsageEvents.$inferInsert;

/**
 * Per-call cost ledger — one row per AI Gateway log entry. Ingested directly
 * from the Cloudflare AI Gateway Logs REST API (the configured LLM gateway,
 * the configured voice gateway) by `apps/api/src/jobs/gateway-cost-ingestion.ts`.
 * Powers the get_tedi_usage/get_org_usage/cost-drilldown/billing-ledger APIs.
 */
export const tediCallCosts = sqliteTable(
	"tedi_call_costs",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").references(() => tedis.id, {
			onDelete: "cascade",
		}), // null for kernel-only/unattributed gateway log rows
		// Direct from the gateway log's own cf-aig-metadata (not a tedis join) --
		// the only attribution path for kernel-only rows, which have no tediId.
		// ENFORCED AT THE DB LEVEL (outside Drizzle's declarative schema -- D1/
		// SQLite can't add a CHECK constraint to an existing table without a
		// full rebuild, so this lives as a trigger instead, declared by
		// `drizzle/20260825174735_declare_tedi_call_costs_org_id_trigger`): a BEFORE INSERT trigger
		// `require_org_id_for_attributed_calls` rejects any row with
		// sessionType IN ('tedi','tedi_observer','kernel') and orgId NULL. Only
		// `sessionType = 'unattributed'` rows may legitimately have a null
		// orgId. If a future insert starts failing with
		// SQLITE_CONSTRAINT_TRIGGER referencing this trigger, that means a code
		// path is generating a gateway call with tediId/kernel-surface metadata
		// but no orgId -- fix the caller, don't touch the trigger.
		orgId: text("org_id").references(() => organizations.id, {
			onDelete: "cascade",
		}),

		// Stable identity of the source AI Gateway log row — the dedupe key.
		gatewayLogId: text("gateway_log_id").notNull(),
		// Which gateway the row was ingested from (the configured LLM or voice gateway).
		gatewayId: text("gateway_id").notNull(),

		snapshotAt: text("snapshot_at").notNull(), // gateway log row's created_at

		// Model identification
		model: text("model").notNull(),
		provider: text("provider"),
		providerResource: text("provider_resource"),
		providerBaseUrl: text("provider_base_url"),
		deployment: text("deployment"),

		// Attribution
		runId: text("run_id"),
		workItemId: text("work_item_id"),
		billingReservationId: text("billing_reservation_id"),
		sessionKeyHash: text("session_key_hash"),
		sessionType: text("session_type", {
			enum: ["tedi", "tedi_observer", "kernel", "unattributed"],
		})
			.notNull()
			.default("unattributed"),
		source: text("source").notNull().default("ai-gateway-log"),

		// Provider-specific non-token usage carried in one compact Gateway
		// metadata envelope. These units remain cost evidence only until a
		// versioned customer price explicitly enables metering.
		usageKind: text("usage_kind"),
		usageUnit: text("usage_unit"),
		usageQuantity: integer("usage_quantity"),

		// Token counts for this single call
		inputTokens: integer("input_tokens").notNull().default(0),
		outputTokens: integer("output_tokens").notNull().default(0),
		cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
		cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
		totalTokens: integer("total_tokens").notNull().default(0),

		// Cost for this single call
		estimatedCostUsd: real("estimated_cost_usd"),
		executionId: text("provider_execution_id"),
		// Monotonic duration of one admitted provider call, including admission
		// and response parsing. Null for historical and gateway-ingested rows.
		callDurationMs: real("call_duration_ms"),
		rawReportedCostUsd: real("raw_reported_cost_usd"),
		rateVersionId: text("provider_rate_version_id"),
		costBasis: text("cost_basis", {
			enum: [
				"gateway_reported",
				"governed_estimate",
				"legacy_estimate",
				"unknown",
			],
		})
			.notNull()
			.default("unknown"),
		costReason: text("cost_reason"),

		// Always 1 — one gateway log row = one call, not a session-delta bucket.
		sessionCount: integer("session_count").notNull().default(0),

		// Carried straight from the gateway log row.
		success: integer("success", { mode: "boolean" }).notNull().default(true),
		cached: integer("cached", { mode: "boolean" }).notNull().default(false),
		// Visibility flag for rows whose cost couldn't be computed/trusted —
		// excluded from spend totals but still recorded.
		dataQuality: text("data_quality", {
			enum: ["ok", "quarantined_no_pricing", "quarantined_failed"],
		})
			.notNull()
			.default("ok"),

		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
		embeddedAttribution: text("embedded_attribution", {
			mode: "json",
		}).$type<EmbeddedUsageAttribution>(),
	},
	(table) => [
		index("idx_call_costs_org").on(table.orgId, table.snapshotAt),
		index("idx_call_costs_created_id").on(table.createdAt, table.id),
		index("idx_call_costs_window").on(table.tediId, table.snapshotAt),
		index("idx_call_costs_model").on(
			table.tediId,
			table.model,
			table.snapshotAt,
		),
		index("idx_call_costs_run").on(table.runId, table.snapshotAt),
		index("idx_call_costs_work_item").on(table.workItemId, table.snapshotAt),
		index("idx_call_costs_billing_reservation").on(table.billingReservationId),
		index("idx_call_costs_reservation_health").on(
			table.billingReservationId,
			table.success,
			table.orgId,
			table.gatewayLogId,
			table.snapshotAt,
		),
		index("idx_call_costs_execution").on(table.executionId),
		uniqueIndex("idx_call_costs_gateway_log_id").on(table.gatewayLogId),
		// Provider-unit settlement reads only the rare rows that carry units, in
		// queue order, instead of scanning every token call.
		index("idx_call_costs_provider_units_queue")
			.on(table.snapshotAt, table.gatewayLogId)
			.where(sql`${table.usageKind} IS NOT NULL`),
	],
);

export type TediCallCost = typeof tediCallCosts.$inferSelect;
export type NewTediCallCost = Omit<
	typeof tediCallCosts.$inferInsert,
	"costBasis"
> & {
	costBasis?: Exclude<TediCallCost["costBasis"], "legacy_estimate">;
};

/**
 * Gateway log ingestion cursor — one row per AI Gateway, tracking the last
 * successfully-ingested log row so the periodic ingestion job resumes forward
 * without reprocessing or double-counting.
 */
export const gatewayLogIngestionCursors = sqliteTable(
	"gateway_log_ingestion_cursors",
	{
		gatewayId: text("gateway_id").primaryKey(),
		lastLogCreatedAt: text("last_log_created_at").notNull(),
		lastLogId: text("last_log_id").notNull(),
		updatedAt: text("updated_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
);

export type GatewayLogIngestionCursor =
	typeof gatewayLogIngestionCursors.$inferSelect;
export type NewGatewayLogIngestionCursor =
	typeof gatewayLogIngestionCursors.$inferInsert;
