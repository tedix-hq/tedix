import { sql } from "drizzle-orm";
import {
	foreignKey,
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { APPROVAL_MODES } from "@tedix/api-contract/schemas/workspace-agent-access";
import { organizations } from "./organizations";
import { createdByKinds } from "./os-actor-kinds";
import { projects } from "./projects";

export const osWorkspaces = sqliteTable(
	"os_workspaces",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status", { enum: ["active", "archived"] })
			.notNull()
			.default("active"),
		/** Instantiation provenance: the blueprint this workspace came from. Plain text, no FK — the record must survive blueprint deletion. Null for hand-created workspaces. */
		sourceBlueprintId: text("source_blueprint_id"),
		/** The exact blueprint revision the instantiation pinned. */
		sourceBlueprintRevisionId: text("source_blueprint_revision_id"),
		/** The pinned revision's per-blueprint counter, denormalized so provenance reads without a second query. */
		sourceBlueprintRevisionNumber: integer("source_blueprint_revision_number"),
		/**
		 * JSON: the `OsBlueprintPreflight` envelope resolved at instantiation —
		 * the per-dependency verdicts, the pins declared, and the pins that
		 * actually resolved. Skills and policy packs version in place with no
		 * history table, so this evidence cannot be reconstructed later.
		 */
		instantiationPreflight: text("instantiation_preflight"),
		/**
		 * Rollback reference: the blueprint revision this workspace was pinned to
		 * BEFORE the most recent applied upgrade, so the workspace can name what it
		 * would return to. Null until an upgrade is applied.
		 */
		previousBlueprintRevisionId: text("previous_blueprint_revision_id"),
		/** The previous pin's per-blueprint counter, denormalized beside its id. */
		previousBlueprintRevisionNumber: integer(
			"previous_blueprint_revision_number",
		),
		/**
		 * JSON: the `OsBlueprintPreflight` envelope that was recorded while the
		 * workspace was pinned to `previous_blueprint_revision_id`. Retained rather
		 * than overwritten — the envelope is audit evidence that cannot be
		 * reconstructed later.
		 */
		previousInstantiationPreflight: text("previous_instantiation_preflight"),
		/**
		 * JSON: the `OsWorkspaceBlueprintDecision` recorded the last time an
		 * operator reviewed an upgrade — `applied` or `stay_pinned`. Its presence is
		 * what separates "we looked and chose not to move" from "nobody looked".
		 */
		blueprintDecision: text("blueprint_decision"),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		/**
		 * `org`: every member of the organization can see the workspace.
		 * `private`: only `owner_user_id` and that member's own personal tedis
		 * can see it or anything in it; no organization role overrides this,
		 * except an owner's or admin's recorded, read-only inspection
		 * (`queries/os-workspace-inspections.ts`).
		 * Declared last because `ALTER TABLE ADD COLUMN` appends.
		 */
		visibility: text("visibility", { enum: ["org", "private"] })
			.notNull()
			.default("org"),
		/** Descope user id of the member who owns a private workspace; null for `org`. */
		ownerUserId: text("owner_user_id"),
		/**
		 * Public delivery URL of the workspace's uploaded icon (Cloudflare
		 * Images), shown instead of its initials. Null when none is set.
		 */
		iconUrl: text("icon_url"),
		/**
		 * The tedi that answers a person's chat message when they pick nobody.
		 * Plain text, no FK: a retired or deleted tedi leaves the workspace
		 * agent answering instead. Null when the workspace agent is the default.
		 */
		defaultTediId: text("default_tedi_id"),
		/**
		 * Whether the agent and tedis may use the computer of the person who
		 * sent a chat message. Null means the default: on in a private
		 * workspace, off in one other people can open.
		 */
		machineAccess: integer("machine_access", { mode: "boolean" }),
		/**
		 * The loosest approval mode members may pick in the workspace's chat.
		 * Null means the default: auto in a private workspace, ask_for_changes
		 * in one other people can open.
		 */
		highestApprovalMode: text("highest_approval_mode", {
			enum: APPROVAL_MODES,
		}),
	},
	(table) => [
		uniqueIndex("os_workspaces_org_id_unique").on(
			table.organizationId,
			table.id,
		),
		uniqueIndex("os_workspaces_org_name_unique").on(
			table.organizationId,
			table.name,
		),
	],
);

/** Tenant-safe association between a Workspace and canonical Work project. */
export const osWorkspaceProjects = sqliteTable(
	"os_workspace_projects",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id").notNull(),
		projectId: text("project_id").notNull(),
		status: text("status", { enum: ["active", "removed"] })
			.notNull()
			.default("active"),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		removedAt: text("removed_at"),
	},
	(table) => [
		foreignKey({
			columns: [table.organizationId, table.workspaceId],
			foreignColumns: [osWorkspaces.organizationId, osWorkspaces.id],
			name: "os_workspace_projects_workspace_fk",
		}).onDelete("cascade"),
		foreignKey({
			columns: [table.organizationId, table.projectId],
			foreignColumns: [projects.orgId, projects.id],
			name: "os_workspace_projects_project_fk",
		}).onDelete("cascade"),
		uniqueIndex("os_workspace_projects_workspace_project_unique").on(
			table.workspaceId,
			table.projectId,
		),
		index("os_workspace_projects_org_project_status_idx").on(
			table.organizationId,
			table.projectId,
			table.status,
		),
		index("os_workspace_projects_org_workspace_status_idx").on(
			table.organizationId,
			table.workspaceId,
			table.status,
		),
	],
);

export const osWorkspaceResources = sqliteTable(
	"os_workspace_resources",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => osWorkspaces.id, { onDelete: "cascade" }),
		slot: text("slot"),
		providerId: text("provider_id").notNull(),
		connectionScope: text("connection_scope", {
			enum: ["tenant", "user"],
		}).notNull(),
		/** Exact owner/account selected for a personal resource; legacy unbound rows cannot delegate. */
		personalOwnerUserId: text("personal_owner_user_id"),
		connectionInstanceId: text("connection_instance_id"),
		providerAccess: text("provider_access", { mode: "json" }).$type<{
			canRead: boolean;
			canWrite: boolean;
		}>(),
		/** JSON string: scopes the canonical connection must grant at use time. */
		requiredScopes: text("required_scopes").notNull().default("[]"),
		resourceType: text("resource_type").notNull(),
		providerResourceId: text("provider_resource_id").notNull(),
		name: text("name").notNull(),
		/** JSON string: bounded non-secret discovery/display metadata. */
		metadata: text("metadata").notNull().default("{}"),
		status: text("status", { enum: ["active", "removed"] })
			.notNull()
			.default("active"),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		removedAt: text("removed_at"),
	},
	(table) => [
		uniqueIndex("os_workspace_resources_workspace_slot_unique").on(
			table.workspaceId,
			table.slot,
		),
		uniqueIndex("os_workspace_resources_provider_object_unique").on(
			table.workspaceId,
			table.providerId,
			table.connectionScope,
			sql`coalesce(${table.personalOwnerUserId}, '')`,
			sql`coalesce(${table.connectionInstanceId}, '')`,
			table.resourceType,
			table.providerResourceId,
		),
		index("os_workspace_resources_org_workspace_idx").on(
			table.organizationId,
			table.workspaceId,
			table.status,
		),
		index("os_workspace_resources_org_provider_object_status_idx").on(
			table.organizationId,
			table.providerId,
			table.resourceType,
			table.providerResourceId,
			table.status,
		),
	],
);

/**
 * Core summary row for one workspace, fed by the workspace store through the
 * automation-events queue and applied idempotently in revision order (newest
 * wins). Cross-workspace readers — the org-wide Work board's project links,
 * admin and search workspace listings, and workspace usage views — read this
 * projection instead of fanning out to the workspace-scoped source tables.
 * The row is rebuildable: `computeOsWorkspaceSummary` re-derives every payload
 * column from the source tables. Once a workspace object reports its own chat
 * counts (`applyOsWorkspaceObjectUsage`), `usage` and `run_status` come from
 * the object and a core snapshot only replaces the Work links.
 */
export const osWorkspaceSummaries = sqliteTable(
	"os_workspace_summaries",
	{
		workspaceId: text("workspace_id")
			.primaryKey()
			.references(() => osWorkspaces.id, { onDelete: "cascade" }),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		/**
		 * Publisher-minted monotonic revision (epoch milliseconds). The
		 * consumer applies only when the message's revision is newer than the
		 * stored one, so out-of-order delivery settles on the newest snapshot.
		 */
		revision: integer("revision").notNull(),
		/** JSON: the workspace's usage rollup (conversations, messages, runs). */
		usage: text("usage").notNull().default("{}"),
		/** JSON: the workspace's run-status rollup (active count, latest run). */
		runStatus: text("run_status").notNull().default("{}"),
		/** JSON: the workspace's active Work project link projections. */
		workLinks: text("work_links").notNull().default("[]"),
		/** Publisher wall clock when the snapshot was computed. */
		publishedAt: text("published_at").notNull(),
		/** Consumer wall clock when this snapshot was applied. */
		appliedAt: text("applied_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(datetime('now'))`),
	},
	(table) => [index("os_workspace_summaries_org_idx").on(table.organizationId)],
);

export type OsWorkspaceRow = typeof osWorkspaces.$inferSelect;
export type NewOsWorkspaceRow = typeof osWorkspaces.$inferInsert;
export type OsWorkspaceProjectRow = typeof osWorkspaceProjects.$inferSelect;
export type NewOsWorkspaceProjectRow = typeof osWorkspaceProjects.$inferInsert;
export type OsWorkspaceSummaryRow = typeof osWorkspaceSummaries.$inferSelect;
export type NewOsWorkspaceSummaryRow = typeof osWorkspaceSummaries.$inferInsert;
export type OsWorkspaceResourceRow = typeof osWorkspaceResources.$inferSelect;
export type NewOsWorkspaceResourceRow =
	typeof osWorkspaceResources.$inferInsert;
