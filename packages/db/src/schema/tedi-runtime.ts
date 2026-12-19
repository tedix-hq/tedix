import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	sqliteTable,
	text,
	unique,
} from "drizzle-orm/sqlite-core";
import { tedis } from "./tedis";

/**
 * Runtime snapshot projected from tedi runtime into D1.
 * This is the "observed state" view used by control plane dashboards and reconcilers.
 */
export const tediRuntimeSnapshots = sqliteTable(
	"tedi_runtime_snapshots",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		source: text("source").notNull().default("tedi-runtime-admin"),
		runtimeStatus: text("runtime_status"),
		runtimeVersion: text("runtime_version"),
		channelStatus: text("channel_status", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		deviceStatus: text("device_status", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		observedAt: text("observed_at").notNull(),
		createdAt: text("created_at").default(sql`(CURRENT_TIMESTAMP)`),
	},
	(table) => [
		index("idx_tedi_runtime_snapshots_observed").on(
			table.tediId,
			table.observedAt,
		),
	],
);

export type TediRuntimeSnapshot = typeof tediRuntimeSnapshots.$inferSelect;
export type NewTediRuntimeSnapshot = typeof tediRuntimeSnapshots.$inferInsert;

/**
 * Short-lived runtime coordination leases.
 *
 * Used for cross-isolate lifecycle coalescing where per-Worker in-memory maps
 * are not sufficient. Leases are updated in place and expire by timestamp; no
 * cleanup job is required for the small bounded keyspace.
 */
export const tediRuntimeLeases = sqliteTable(
	"tedi_runtime_leases",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id")
			.notNull()
			.references(() => tedis.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		owner: text("owner").notNull(),
		expiresAt: integer("expires_at").notNull(),
		createdAt: text("created_at")
			.default(sql`(CURRENT_TIMESTAMP)`)
			.notNull(),
		updatedAt: text("updated_at")
			.default(sql`(CURRENT_TIMESTAMP)`)
			.notNull(),
	},
	(table) => [
		unique("tedi_runtime_leases_scope_unique").on(table.tediId, table.name),
		index("idx_tedi_runtime_leases_expires").on(table.expiresAt),
	],
);

export type TediRuntimeLease = typeof tediRuntimeLeases.$inferSelect;
export type NewTediRuntimeLease = typeof tediRuntimeLeases.$inferInsert;
