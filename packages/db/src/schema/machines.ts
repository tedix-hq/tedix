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
import { MACHINE_TOOL_CALL_STATUS_VALUES } from "@tedix/api-contract/schemas/machine-tool-calls";
import { MACHINE_STORED_TOOL_NAMES } from "@tedix/api-contract/schemas/machine-tool-names";
import { MACHINE_STORED_GRANT_TOOL_VALUES } from "@tedix/api-contract/schemas/machine-grants";
import { organizations } from "./organizations";

/** Last successful tool-queue poll per machine, keyed by its lowercase name. */
export const machineToolPolls = sqliteTable(
	"machine_tool_polls",
	{
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		machineName: text("machine_name").notNull(),
		lastPolledAt: text("last_polled_at").notNull(),
		connectionEpoch: integer("connection_epoch").notNull().default(0),
	},
	(table) => [primaryKey({ columns: [table.orgId, table.machineName] })],
);

export const MACHINE_TOOL_CALL_REQUESTER_TYPE_VALUES = [
	"user",
	"tedi",
] as const;
export type MachineToolCallRequesterType =
	(typeof MACHINE_TOOL_CALL_REQUESTER_TYPE_VALUES)[number];

/**
 * One read-only tool call queued for a named machine. The machine's runner
 * claims it and stores a bounded result.
 */
export const machineToolCalls = sqliteTable(
	"machine_tool_calls",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		machineName: text("machine_name").notNull(),
		tool: text("tool", { enum: MACHINE_STORED_TOOL_NAMES }).notNull(),
		/** The tool's input as JSON text. */
		input: text("input").notNull(),
		requestedByType: text("requested_by_type", {
			enum: MACHINE_TOOL_CALL_REQUESTER_TYPE_VALUES,
		}).notNull(),
		requestedById: text("requested_by_id").notNull(),
		status: text("status", { enum: MACHINE_TOOL_CALL_STATUS_VALUES })
			.notNull()
			.default("pending"),
		result: text("result"),
		error: text("error"),
		/** The runner that claimed the call; only it may store the result. */
		claimedByReporterId: text("claimed_by_reporter_id"),
		createdAt: text("created_at").notNull(),
		claimedAt: text("claimed_at"),
		finishedAt: text("finished_at"),
		/** A call no runner claimed by this time expires. */
		expiresAt: text("expires_at").notNull(),
	},
	(table) => [
		index("idx_machine_tool_calls_machine_status").on(
			table.orgId,
			table.machineName,
			table.status,
			table.createdAt,
		),
		check(
			"chk_machine_tool_calls_bounds",
			sql`length(${table.input}) <= 220000
				AND (${table.result} IS NULL OR length(${table.result}) <= 20000)
				AND (${table.error} IS NULL OR length(${table.error}) <= 1000)`,
		),
	],
);

/**
 * A Mac a signed-in member linked to the organization from the Desktop app.
 * Its runner claims tool calls only with the device key handed out once at
 * linking; Tedix keeps only the key's hash. Active devices have distinct
 * names, so two Macs that share a name stay two devices.
 */
export const machineDevices = sqliteTable(
	"machine_devices",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		/** The machine name its runner reports and calls are queued for. */
		name: text("name").notNull(),
		/** The name in lowercase, unique among the organization's active devices. */
		nameKey: text("name_key").notNull(),
		/** SHA-256 of the device key, hex. */
		keyHash: text("key_hash").notNull(),
		/** The account whose runner may use the key, such as `user:<id>`. */
		ownerAccount: text("owner_account").notNull(),
		linkedByUserId: text("linked_by_user_id").notNull(),
		linkedByName: text("linked_by_name"),
		linkedAt: text("linked_at").notNull(),
		lastSeenAt: text("last_seen_at"),
		revokedAt: text("revoked_at"),
		revokedByUserId: text("revoked_by_user_id"),
	},
	(table) => [
		uniqueIndex("uq_machine_devices_active_name")
			.on(table.orgId, table.nameKey)
			.where(sql`revoked_at IS NULL`),
		index("idx_machine_devices_org").on(table.orgId, table.linkedAt),
		check(
			"chk_machine_devices_strings",
			sql`length(${table.name}) BETWEEN 1 AND 100
				AND length(${table.keyHash}) = 64
				AND (${table.linkedByName} IS NULL OR length(${table.linkedByName}) <= 200)`,
		),
	],
);

export type MachineDeviceRow = typeof machineDevices.$inferSelect;

export type MachineToolCallRow = typeof machineToolCalls.$inferSelect;
export type NewMachineToolCallRow = typeof machineToolCalls.$inferInsert;

/**
 * A standing grant from a machine's owner: one tedi may use one tool (or
 * every write tool) on that machine until `expiresAt`, optionally only in one
 * approved folder and, for `run_command`, only one command or command prefix.
 */
export const machineToolGrants = sqliteTable(
	"machine_tool_grants",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		/** As the machine reports it; matched without regard to case. */
		machineName: text("machine_name").notNull(),
		granteeType: text("grantee_type", {
			enum: MACHINE_TOOL_CALL_REQUESTER_TYPE_VALUES,
		}).notNull(),
		granteeId: text("grantee_id").notNull(),
		tool: text("tool", { enum: MACHINE_STORED_GRANT_TOOL_VALUES }).notNull(),
		command: text("command"),
		assignmentId: text("assignment_id"),
		profileRevision: text("profile_revision"),
		folder: text("folder"),
		/** The machine owner's user id when the grant was made. */
		grantedBy: text("granted_by").notNull(),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		revokedAt: text("revoked_at"),
		revokedBy: text("revoked_by"),
	},
	(table) => [
		index("idx_machine_tool_grants_grantee").on(
			table.orgId,
			table.granteeType,
			table.granteeId,
			table.expiresAt,
		),
		index("idx_machine_tool_grants_org_expires").on(
			table.orgId,
			table.expiresAt,
		),
		check(
			"chk_machine_tool_grants_bounds",
			sql`(${table.command} IS NULL OR length(${table.command}) <= 500)
				AND (${table.folder} IS NULL OR length(${table.folder}) <= 40)`,
		),
	],
);

export type MachineToolGrantRow = typeof machineToolGrants.$inferSelect;
