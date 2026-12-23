import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type {
	ToolExecutionTaskSupport,
	ToolIcon,
} from "@tedix/api-contract/schemas/tools";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { appCatalog, type HealthStatus, type Source } from "./catalog";

// Error classification for debugging
export const errorClassEnum = [
	"timeout",
	"dns",
	"tls",
	"auth",
	"waf",
	"transport",
	"protocol",
	"unknown",
] as const;
export type ErrorClass = (typeof errorClassEnum)[number];

// Transport types
export const transportTypeEnum = ["streamable-http", "sse"] as const;
export type TransportType = (typeof transportTypeEnum)[number];

// ============================================
// Health History Table (Per-Check Records)
// ============================================

/**
 * Health check history for uptime calculations and debugging
 */
export const appCatalogHealthHistory = sqliteTable(
	"app_catalog_health_history",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id")
			.notNull()
			.references(() => appCatalog.id, { onDelete: "cascade" }),

		// Check result
		checkedAt: text("checked_at").notNull(),
		status: text("status").$type<HealthStatus>().notNull(),

		// Timing
		connectTimeMs: integer("connect_time_ms"),
		totalTimeMs: integer("total_time_ms"),

		// Connection details
		transportUsed: text("transport_used").$type<TransportType>(),
		authState: text("auth_state").$type<"none" | "required" | "failed">(),

		// Server info (captured at check time)
		serverVersion: text("server_version"),
		toolCount: integer("tool_count"),
		resourceCount: integer("resource_count"),
		promptCount: integer("prompt_count"),

		// Error details (for debugging)
		errorMessage: text("error_message"),
		errorClass: text("error_class").$type<ErrorClass>(),
	},
	(table) => [
		index("health_history_checked_idx").on(table.checkedAt),
		// Composite index for uptime queries
		index("health_history_app_checked_idx").on(
			table.catalogAppId,
			table.checkedAt,
			table.status,
		),
	],
);

export type CatalogHealthHistory = typeof appCatalogHealthHistory.$inferSelect;
export type NewCatalogHealthHistory =
	typeof appCatalogHealthHistory.$inferInsert;

// ============================================
// Sync Logs Table
// ============================================

/**
 * Sync logs for tracking directory updates
 */
export const appCatalogSyncLogs = sqliteTable(
	"app_catalog_sync_logs",
	{
		id: text("id").primaryKey(),

		// Sync metadata
		syncType: text("sync_type").notNull(), // 'full' | 'incremental' | 'single_app'
		source: text("source").$type<Source>(), // Which platform was synced
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at"),

		// Results
		appsDiscovered: integer("apps_discovered").default(0),
		appsUpdated: integer("apps_updated").default(0),
		appsRemoved: integer("apps_removed").default(0),
		appsFailed: integer("apps_failed").default(0),

		// Status
		status: text("status").default("running"), // running | completed | failed
		error: text("error"),

		// Details
		details: text("details", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
	},
	(table) => [
		index("idx_app_catalog_sync_logs_started").on(table.startedAt, table.id),
	],
);

export type AppCatalogSyncLog = typeof appCatalogSyncLogs.$inferSelect;
export type NewAppCatalogSyncLog = typeof appCatalogSyncLogs.$inferInsert;

// ============================================
// Catalog Changes Table (Change Detection)
// ============================================

/**
 * Tracks changes detected during catalog sync operations.
 * Records field-level diffs for updates, and lifecycle events (added/removed).
 */
export const appCatalogChanges = sqliteTable(
	"app_catalog_changes",
	{
		id: text("id").primaryKey(), // uuid
		catalogAppId: text("catalog_app_id")
			.notNull()
			.references(() => appCatalog.id, { onDelete: "cascade" }),
		changeType: text("change_type", {
			enum: ["added", "removed", "updated", "version_bump"],
		}).notNull(),
		fieldName: text("field_name"), // null for added/removed
		oldValue: text("old_value"),
		newValue: text("new_value"),
		versionBefore: text("version_before"),
		versionAfter: text("version_after"),
		detectedAt: text("detected_at")
			.notNull()
			.default(sql`(CURRENT_TIMESTAMP)`),
		syncLogId: text("sync_log_id"),
	},
	(table) => [
		index("idx_catalog_changes_app").on(table.catalogAppId, table.detectedAt),
		index("idx_catalog_changes_type").on(table.changeType, table.detectedAt),
	],
);

export type AppCatalogChange = typeof appCatalogChanges.$inferSelect;
export type NewAppCatalogChange = typeof appCatalogChanges.$inferInsert;

// ============================================
// Upstream Drift Reports Table
// ============================================

/**
 * Upstream drift detection reports for catalog apps.
 * Catalog-centric: one report per catalog app per scan cycle.
 * Stores detected MCP tool contract and metadata drift between the catalog's
 * recorded snapshot and the live upstream MCP server.
 */
export const upstreamDriftReports = sqliteTable(
	"upstream_drift_reports",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		catalogAppId: text("catalog_app_id")
			.notNull()
			.references(() => appCatalog.id, { onDelete: "cascade" }),
		catalogAppName: text("catalog_app_name").notNull(),
		addedTools: integer("added_tools").notNull().default(0),
		removedTools: integer("removed_tools").notNull().default(0),
		changedTools: integer("changed_tools").notNull().default(0),
		drifts: text("drifts", { mode: "json" })
			.notNull()
			.$type<ToolDriftReportItem[]>(),
		summary: text("summary").notNull(),
		checkedAt: text("checked_at")
			.notNull()
			.$defaultFn(() => new Date().toISOString()),
		resolvedAt: text("resolved_at"),
	},
	(table) => [
		uniqueIndex("drift_reports_catalog_app_unique").on(table.catalogAppId),
		index("drift_reports_checked_idx").on(table.checkedAt),
	],
);

/**
 * Drift item shape stored in the JSON `drifts` column.
 * Catalog-centric: references catalog tool IDs, not org app tool rows.
 */
export interface ToolDriftReportItem {
	toolName: string;
	driftType:
		| "schema_changed"
		| "description_changed"
		| "metadata_changed"
		| "new_upstream"
		| "removed_upstream";
	catalogToolId?: string;
	currentDescription?: string;
	upstreamDescription?: string;
	currentSchema?: Record<string, JsonValue>;
	upstreamSchema?: Record<string, JsonValue>;
	currentOutputSchema?: Record<string, JsonValue> | null;
	upstreamOutputSchema?: Record<string, JsonValue> | null;
	currentMetadata?: {
		title: string | null;
		icons: ToolIcon[] | null;
		executionTaskSupport: ToolExecutionTaskSupport | null;
		annotations: ToolAnnotations | null;
		meta: Record<string, JsonValue> | null;
	};
	upstreamMetadata?: {
		title: string | null;
		icons: ToolIcon[] | null;
		executionTaskSupport: ToolExecutionTaskSupport | null;
		annotations: ToolAnnotations | null;
		meta: Record<string, JsonValue> | null;
	};
}

export type UpstreamDriftReport = typeof upstreamDriftReports.$inferSelect;
export type NewUpstreamDriftReport = typeof upstreamDriftReports.$inferInsert;
