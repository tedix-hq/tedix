import { sqliteTable, integer, text, index } from "drizzle-orm/sqlite-core";
import type { AgentSessionEventRow } from "./agent-session-requests";
import type {
	appCatalogHealthHistory,
	appCatalogSyncLogs,
} from "./catalog-sync";

/** Timeline payload and original cursor coordinates. Core owns processing and replay. */
export const archivedAgentSessionEvents = sqliteTable(
	"agent_session_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		harness: text("harness").$type<AgentSessionEventRow["harness"]>().notNull(),
		sessionKey: text("session_key").notNull(),
		repository: text("repository"),
		kind: text("kind").$type<AgentSessionEventRow["kind"]>().notNull(),
		sourceAt: text("source_at").notNull(),
		sequence: integer("sequence").notNull(),
		body: text("body").notNull(),
		bodyR2Key: text("body_r2_key"),
		activity: text("activity"),
	},
	(table) => [
		index("idx_agent_session_events_org_user_source_at").on(
			table.organizationId,
			table.userId,
			table.sourceAt,
			table.id,
		),
	],
);

/** Finished sync runs. Core keeps running rows and the replay guard's source. */
export const archivedCatalogSyncLogs = sqliteTable(
	"app_catalog_sync_logs",
	{
		id: text("id").primaryKey(),
		syncType: text("sync_type").notNull(),
		source:
			text("source").$type<
				(typeof appCatalogSyncLogs.$inferSelect)["source"]
			>(),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at"),
		appsDiscovered: integer("apps_discovered").default(0),
		appsUpdated: integer("apps_updated").default(0),
		appsRemoved: integer("apps_removed").default(0),
		appsFailed: integer("apps_failed").default(0),
		status: text("status").default("running"),
		error: text("error"),
		details: text("details", { mode: "json" }).$type<
			(typeof appCatalogSyncLogs.$inferSelect)["details"]
		>(),
	},
	(table) => [
		index("idx_catalog_sync_logs_started").on(table.startedAt, table.id),
	],
);

/** Health checks without the catalog foreign key; core owns the app rows. */
export const archivedCatalogHealthHistory = sqliteTable(
	"app_catalog_health_history",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		checkedAt: text("checked_at").notNull(),
		status: text("status")
			.$type<(typeof appCatalogHealthHistory.$inferSelect)["status"]>()
			.notNull(),
		connectTimeMs: integer("connect_time_ms"),
		totalTimeMs: integer("total_time_ms"),
		transportUsed:
			text("transport_used").$type<
				(typeof appCatalogHealthHistory.$inferSelect)["transportUsed"]
			>(),
		authState:
			text("auth_state").$type<
				(typeof appCatalogHealthHistory.$inferSelect)["authState"]
			>(),
		serverVersion: text("server_version"),
		toolCount: integer("tool_count"),
		resourceCount: integer("resource_count"),
		promptCount: integer("prompt_count"),
		errorMessage: text("error_message"),
		errorClass:
			text("error_class").$type<
				(typeof appCatalogHealthHistory.$inferSelect)["errorClass"]
			>(),
	},
	(table) => [
		index("health_history_checked_idx").on(table.checkedAt, table.id),
		index("health_history_app_checked_idx").on(
			table.catalogAppId,
			table.checkedAt,
			table.status,
		),
	],
);
