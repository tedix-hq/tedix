import { sql } from "drizzle-orm";
import {
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { AppTriggerChoice } from "@tedix/api-contract/schemas/os-app-runtime";
import { organizations } from "./organizations";
import { createdByKinds } from "./os-actor-kinds";
import { osWorkspaceResources, osWorkspaces } from "./os-workspaces";

export const osGadgets = sqliteTable(
	"os_gadgets",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => osWorkspaces.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status", { enum: ["active", "archived"] })
			.notNull()
			.default("active"),
		/** Pointer to the serving `os_gadget_revisions.id`; no FK (circular), queries maintain it. */
		currentRevisionId: text("current_revision_id"),
		/** Maintained with the current revision so the platform tick never parses unrelated manifests. */
		hasRuntimeTriggers: integer("has_runtime_triggers", { mode: "boolean" })
			.notNull()
			.default(false),
		/** Maintained with the current revision for indexed Work navigation. */
		hasWorkNavigation: integer("has_work_navigation", { mode: "boolean" })
			.notNull()
			.default(false),
		/** A person's switch per trigger id, with the trigger definition it was made for: it survives revisions that leave the trigger unchanged; a changed or reused id falls back to its default (schedules off). */
		triggerEnabled: text("trigger_enabled", { mode: "json" })
			.$type<Record<string, AppTriggerChoice>>()
			.notNull()
			.default({}),
		/** Per-gadget instantiation lineage: the blueprint revision that declared it. Plain text, no FK — must survive blueprint deletion. */
		sourceBlueprintRevisionId: text("source_blueprint_revision_id"),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(datetime('now'))`),
	},
	(table) => [
		uniqueIndex("os_gadgets_workspace_name_unique").on(
			table.workspaceId,
			table.name,
		),
		// One organization's active apps, oldest first. With only
		// (organization_id) the navigation list took the cross-organization
		// status index and read about 2,900 rows per call (20 Nov 2026).
		index("os_gadgets_org_status_created_idx").on(
			table.organizationId,
			table.status,
			table.createdAt,
			table.id,
		),
		index("os_gadgets_status_created_idx").on(
			table.status,
			table.createdAt,
			table.id,
		),
		index("os_gadgets_org_work_status_created_idx").on(
			table.organizationId,
			table.hasWorkNavigation,
			table.status,
			table.createdAt,
			table.id,
		),
		index("os_gadgets_triggers_status_created_idx").on(
			table.hasRuntimeTriggers,
			table.status,
			table.createdAt,
			table.id,
		),
	],
);

export const osConnectionSubscriptions = sqliteTable(
	"os_connection_subscriptions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		gadgetId: text("gadget_id")
			.notNull()
			.references(() => osGadgets.id, { onDelete: "cascade" }),
		connectionInstanceId: text("connection_instance_id").notNull(),
		connectionResourceId: text("connection_resource_id")
			.notNull()
			.references(() => osWorkspaceResources.id, { onDelete: "cascade" }),
		eventType: text("event_type").notNull(),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		pollSkillId: text("poll_skill_id"),
		pollCursorAt: text("poll_cursor_at").notNull(),
		pollCheckedAt: text("poll_checked_at").notNull().default(""),
		pollCursorId: text("poll_cursor_id").notNull().default(""),
	},
	(table) => [
		uniqueIndex("os_connection_subscriptions_filter_idx").on(
			table.organizationId,
			table.connectionResourceId,
			table.gadgetId,
			table.eventType,
		),
		index("os_connection_subscriptions_poll_idx").on(
			table.enabled,
			table.pollSkillId,
		),
	],
);

export const osConnectionDeliveries = sqliteTable(
	"os_connection_deliveries",
	{
		id: text("id").primaryKey(),
		subscriptionId: text("subscription_id")
			.notNull()
			.references(() => osConnectionSubscriptions.id, { onDelete: "cascade" }),
		providerEventId: text("provider_event_id").notNull(),
		payload: text("payload").notNull(),
		attempts: integer("attempts").notNull().default(0),
		nextAttemptAt: text("next_attempt_at"),
	},
	(table) => [
		uniqueIndex("os_connection_deliveries_event_idx").on(
			table.subscriptionId,
			table.providerEventId,
		),
		index("os_connection_deliveries_next_idx").on(table.nextAttemptAt),
	],
);

export const osGadgetRevisions = sqliteTable(
	"os_gadget_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		gadgetId: text("gadget_id")
			.notNull()
			.references(() => osGadgets.id, { onDelete: "cascade" }),
		revision: integer("revision").notNull(),
		/** JSON string: declared capabilities, entry, notes. */
		manifest: text("manifest").notNull(),
		sourceArtifactRef: text("source_artifact_ref"),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
	},
	(table) => [
		uniqueIndex("os_gadget_revisions_gadget_revision_unique").on(
			table.gadgetId,
			table.revision,
		),
		index("os_gadget_revisions_org_idx").on(table.organizationId),
		// Match listCardSourceApps so unrelated manifests are skipped before the join.
		index("os_gadget_revisions_card_source_org_idx")
			.on(table.organizationId, table.gadgetId, table.id)
			.where(
				sql`(json_extract(manifest, '$.entry') IN ('tedix:app/card-review', 'tedix:app/decision-deck') OR (json_extract(manifest, '$.entry') = 'tedix:runtime/v1' AND json_extract(manifest, '$.config.settings.workView') = 'deck'))`,
			),
	],
);

/**
 * Source files of a runtime app (manifest entry `tedix:runtime/v1`), one row
 * per gadget revision. Kept beside the manifest, not inside it: a manifest is
 * settings, a program is code, and the code can be far larger. The row is
 * written in the same D1 batch as its revision and shares its id.
 *
 * The files themselves live once per organization in `os_gadget_code_blobs`;
 * this row points at them with `files_sha256` and keeps `files` empty. A row
 * written before that split still carries its files inline and has no hash.
 */
export const osGadgetCode = sqliteTable(
	"os_gadget_code",
	{
		/** Equals `os_gadget_revisions.id`; a revision has at most one code row. */
		revisionId: text("revision_id")
			.primaryKey()
			.references(() => osGadgetRevisions.id, { onDelete: "cascade" }),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		gadgetId: text("gadget_id")
			.notNull()
			.references(() => osGadgets.id, { onDelete: "cascade" }),
		/** Empty when `filesSha256` is set; otherwise the JSON object inline. */
		files: text("files").notNull(),
		/** Total length of all files; bounds reads before parsing. */
		codeLength: integer("code_length").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		/** Key of the shared files in `os_gadget_code_blobs`, same organization. */
		filesSha256: text("files_sha256"),
	},
	(table) => [
		index("os_gadget_code_gadget_idx").on(table.gadgetId, table.createdAt),
		index("os_gadget_code_org_idx").on(table.organizationId),
	],
);

/**
 * Source files of runtime apps, stored once per organization and content. An
 * editor installed on many outputs writes the same files every time; they all
 * point at one row here. `sha256` is the hex digest of `files` as UTF-8.
 */
export const osGadgetCodeBlobs = sqliteTable(
	"os_gadget_code_blobs",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		sha256: text("sha256").notNull(),
		/** JSON object: file name -> source text. */
		files: text("files").notNull(),
		codeLength: integer("code_length").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
	},
	(table) => [primaryKey({ columns: [table.organizationId, table.sha256] })],
);

export type OsGadgetRow = typeof osGadgets.$inferSelect;
export type NewOsGadgetRow = typeof osGadgets.$inferInsert;
export type OsGadgetRevisionRow = typeof osGadgetRevisions.$inferSelect;
export type NewOsGadgetRevisionRow = typeof osGadgetRevisions.$inferInsert;
export type OsGadgetCodeRow = typeof osGadgetCode.$inferSelect;
export type OsGadgetCodeBlobRow = typeof osGadgetCodeBlobs.$inferSelect;
