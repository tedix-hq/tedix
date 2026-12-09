import { sql } from "drizzle-orm";
import {
	index,
	foreignKey,
	integer,
	primaryKey,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { APPROVAL_MODES } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { AppTriggerChoice } from "@tedix/api-contract/schemas/os-app-runtime";
import { organizations } from "./organizations";
import { projects } from "./projects";

/**
 * Tedix OS workspace domain (v1). D1 is canonical.
 *
 * A workspace is the tenant-scoped container users and tedis work inside; a
 * gadget is an installable surface within one workspace; a blueprint is a
 * reusable, versioned workspace definition. Gadgets and blueprints are
 * versioned through append-only revision tables — `current_revision_id` is a
 * plain text pointer (no FK: the reference is circular) that the query layer
 * maintains inside the same `db.batch()` that writes the revision row. Durable
 * collaboration proposals are non-canonical review branches pinned to one of
 * those immutable revisions; only their explicit merge batch may advance the
 * pointer.
 *
 * This domain is separate from the provisioned-instance bridge tables in
 * `os-instances.ts`; those tables own deployment state rather than product
 * workspace state.
 */

const createdByKinds = ["user", "tedi", "external_agent", "service"] as const;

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

export const osBlueprints = sqliteTable(
	"os_blueprints",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		description: text("description"),
		status: text("status", { enum: ["draft", "published", "archived"] })
			.notNull()
			.default("draft"),
		/**
		 * Catalog visibility: `org` keeps the blueprint private to its
		 * organization; `catalog` lists a published blueprint in the
		 * cross-organization gallery (name, description, gadget count, and the
		 * owning organization's display name are the only fields that cross the
		 * tenant boundary).
		 */
		visibility: text("visibility", { enum: ["org", "catalog"] })
			.notNull()
			.default("org"),
		archivedFrom: text("archived_from", { mode: "json" }).$type<{
			status: "draft" | "published";
			visibility: "org" | "catalog";
		}>(),
		/** Pointer to the serving `os_blueprint_revisions.id`; no FK (circular), queries maintain it. */
		currentRevisionId: text("current_revision_id"),
		/**
		 * JSON: the `OsBlueprintLineage` fork chain — nearest ancestor first —
		 * recorded by the platform when this blueprint was forked from another one
		 * (a gallery import or an export/import round trip). Null for hand-authored
		 * blueprints.
		 *
		 * Deliberately NOT part of `os_blueprint_revisions.definition`: a definition
		 * is caller-supplied on every `blueprints.revise`, so lineage living there
		 * would be forgeable. This column is only ever written by the fork paths.
		 */
		lineage: text("lineage"),
		/**
		 * When a platform admin added this catalog blueprint to the gallery's
		 * Featured set; null when it is not featured. Written only by the
		 * platform-admin curation verb, never by the owning organization.
		 */
		featuredAt: text("featured_at"),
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
		uniqueIndex("os_blueprints_org_name_unique").on(
			table.organizationId,
			table.name,
		),
	],
);

export const osBlueprintRevisions = sqliteTable(
	"os_blueprint_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		blueprintId: text("blueprint_id")
			.notNull()
			.references(() => osBlueprints.id, { onDelete: "cascade" }),
		revision: integer("revision").notNull(),
		/** JSON string (`OsBlueprintDefinition`): declared gadgets plus the version-pinned `requirements` declaration. */
		definition: text("definition").notNull(),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		publishedAt: text("published_at"),
	},
	(table) => [
		uniqueIndex("os_blueprint_revisions_blueprint_revision_unique").on(
			table.blueprintId,
			table.revision,
		),
		index("os_blueprint_revisions_org_idx").on(table.organizationId),
	],
);

/**
 * True for every execution: `created_at` is text and never null, and no text
 * sorts before the empty string. It is the WHERE of
 * idx_os_gadget_executions_org_workspace_environment_latest and of the one
 * read that uses it, word for word. SQLite offers a partial index only to a
 * query that states the index's condition, so no other read of executions can
 * be planned onto it. The unary plus stops SQLite from taking this as the
 * start of a range.
 */
export const anyOsGadgetExecution = sql`+created_at >= ''`;

/**
 * Governed Gadget execution receipts. Every run — admitted or denied — records
 * the accountable actor, the pinned revision, the explicit capability set, the
 * policy decision, and (on completion) outputs, costs, and evidence refs.
 *
 * A governed run (caller supplied a tedi) DISPATCHES the skill the gadget's
 * manifest names through skill-runtime `/run`; the lineage columns pin the
 * dispatched run so the runtime — not the caller — settles the receipt.
 * Admission-only receipts (no `run_id`) keep the legacy caller-executor
 * contract and settle through the public complete verb.
 *
 * These rows are audit evidence, so `workspace_id` / `gadget_id` /
 * `revision_id` (and every lineage id) are deliberately plain text with no FK:
 * a receipt must survive the deletion of the gadget it ran against. Only the
 * organization cascade applies.
 */
export const osGadgetExecutions = sqliteTable(
	"os_gadget_executions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id").notNull(),
		gadgetId: text("gadget_id").notNull(),
		/** Pinned `os_gadget_revisions.id`; null when admission was denied before any revision existed. */
		revisionId: text("revision_id"),
		/** Pinned per-gadget revision number matching `revision_id`. */
		revision: integer("revision"),
		status: text("status", {
			enum: [
				"denied",
				"queued",
				"awaiting_approval",
				"running",
				"paused",
				"completed",
				"failed",
				"canceled",
			],
		}).notNull(),
		/** JSON array: the explicit capability set granted at admission. */
		grantedCapabilities: text("granted_capabilities").notNull(),
		/** JSON: the admission decision — `{ allowed, reasons, decisions? }`. */
		policyDecision: text("policy_decision").notNull(),
		/** JSON: caller-supplied execution input; null when none was given. */
		input: text("input"),
		/** JSON: runtime-reported output recorded at settlement. */
		output: text("output"),
		/** Verified gzip JSON containing the original input and output strings. */
		bodyR2Key: text("body_r2_key"),
		bodyBytes: integer("body_bytes"),
		/** Trace call id and first-event ordering fields needed before pagination. */
		traceMetadata: text("trace_metadata"),
		workspaceOutputSha256: text("workspace_output_sha256"),
		error: text("error"),
		/** JSON: runtime-reported cost summary recorded at settlement. */
		costs: text("costs"),
		/** JSON array: artifact/evidence references recorded from runtime evidence. */
		evidenceRefs: text("evidence_refs"),
		/** Dispatched `skill_runs.id`; null while approval is still pending or on historical receipts. */
		runId: text("run_id"),
		/** Engine workflow instance backing the dispatched run. */
		workflowInstanceId: text("workflow_instance_id"),
		/** The tedi the governed run executes as; null only on historical receipts. */
		tediId: text("tedi_id"),
		/** Work Item admitted with the run, when the caller linked one. */
		workItemId: text("work_item_id"),
		/** Evidence/trace bundle reference recorded by runtime settlement. */
		traceBundleId: text("trace_bundle_id"),
		/** Billing reservation taken at dispatch admission. */
		billingReservationId: text("billing_reservation_id"),
		/** `tedi_approval_requests.id` parked on an awaiting_approval receipt. */
		approvalRequestId: text("approval_request_id"),
		/** Deploy environment that admitted the dispatch (dev rows share prod D1). */
		runtimeEnvironment: text("runtime_environment"),
		/** External-agent session that started the run, when one was attested. */
		agentSessionId: text("agent_session_id"),
		/** JSON OsDerivedAccessEnvelope captured from the admitted resource grants. */
		resourceAccessEnvelope: text("resource_access_envelope"),
		/** Mirror of the dispatched run's execution epoch at admission. */
		executionEpoch: integer("execution_epoch").notNull().default(0),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		completedAt: text("completed_at"),
	},
	(table) => [
		index("idx_os_gadget_executions_completed").on(table.completedAt),
		index("idx_os_gadget_executions_inline_bodies")
			.on(sql`coalesce(${table.completedAt}, ${table.createdAt})`)
			.where(
				sql`${table.bodyR2Key} IS NULL AND (${table.input} IS NOT NULL OR ${table.output} IS NOT NULL) AND ${table.status} IN ('completed', 'failed', 'canceled', 'denied')`,
			),
		index("idx_os_gadget_executions_run").on(
			table.organizationId,
			table.runId,
			table.runtimeEnvironment,
		),
		index("os_gadget_executions_org_workspace_environment_idx").on(
			table.organizationId,
			table.workspaceId,
			table.runtimeEnvironment,
		),
		// The stalled-work inventory reads a workspace's latest execution from
		// the end of this index: the latest completion, and the latest start
		// among executions not yet completed.
		index("idx_os_gadget_executions_org_workspace_environment_latest")
			.on(
				table.organizationId,
				table.workspaceId,
				table.runtimeEnvironment,
				table.completedAt,
				table.createdAt,
			)
			.where(anyOsGadgetExecution),
		index("os_gadget_executions_gadget_idx").on(
			table.gadgetId,
			table.createdAt,
		),
	],
);

/**
 * Agent-authored collaboration proposals are durable review records, not live
 * collaborative room state and not canonical artifact revisions. A proposal is pinned to one
 * immutable gadget/output revision. Streaming replaces only its preview body
 * and advances `sequence`; an explicit merge appends the next canonical
 * revision and records the resulting revision here in one D1 batch.
 */
export const osCollaborationProposals = sqliteTable(
	"os_collaboration_proposals",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workspaceId: text("workspace_id")
			.notNull()
			.references(() => osWorkspaces.id, { onDelete: "cascade" }),
		documentType: text("document_type", {
			enum: ["gadget", "output"],
		}).notNull(),
		/** Gadget/output id. Plain text because the target table depends on document_type. */
		documentId: text("document_id").notNull(),
		baseRevisionId: text("base_revision_id").notNull(),
		baseRevision: integer("base_revision").notNull(),
		status: text("status", {
			enum: ["open", "accepted", "rejected", "merged"],
		})
			.notNull()
			.default("open"),
		sourceKind: text("source_kind", {
			enum: ["chat", "run", "agent_session", "user"],
		}).notNull(),
		sourceId: text("source_id").notNull(),
		/** Null on legacy caller-asserted rows; 1 on server-attested producers. */
		sourceAttestationVersion: integer("source_attestation_version"),
		/** Latest full JSON preview. Never read as canonical artifact content. */
		content: text("content").notNull(),
		sequence: integer("sequence").notNull().default(0),
		createdByKind: text("created_by_kind", { enum: createdByKinds }).notNull(),
		createdById: text("created_by_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		updatedAt: text("updated_at")
			.notNull()
			.default(sql`(datetime('now'))`),
		decisionRationale: text("decision_rationale"),
		decisionEvidenceRefs: text("decision_evidence_refs")
			.notNull()
			.default("[]"),
		decidedByKind: text("decided_by_kind", { enum: createdByKinds }),
		decidedById: text("decided_by_id"),
		decidedAt: text("decided_at"),
		mergeRationale: text("merge_rationale"),
		mergeEvidenceRefs: text("merge_evidence_refs").notNull().default("[]"),
		mergedByKind: text("merged_by_kind", { enum: createdByKinds }),
		mergedById: text("merged_by_id"),
		mergedAt: text("merged_at"),
		resultRevisionId: text("result_revision_id"),
		resultRevision: integer("result_revision"),
	},
	(table) => [
		index("os_collaboration_proposals_document_idx").on(
			table.organizationId,
			table.workspaceId,
			table.documentType,
			table.documentId,
			table.updatedAt,
		),
		index("os_collaboration_proposals_source_idx").on(
			table.organizationId,
			table.sourceKind,
			table.sourceId,
		),
		// Every proposal on one file, whichever workspace it was made in: a
		// file can move to another workspace and keep its proposals.
		index("os_collaboration_proposals_org_document_idx").on(
			table.organizationId,
			table.documentType,
			table.documentId,
		),
	],
);

/** One owner-approved member capability: propose drafts of one linked skill. */
export const osWorkspaceSkillDraftGrants = sqliteTable(
	"os_workspace_skill_draft_grants",
	{
		organizationId: text("organization_id").notNull(),
		memberId: text("member_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		resourceId: text("resource_id").notNull(),
		skillId: text("skill_id").notNull(),
		enabled: integer("enabled", { mode: "boolean" }).notNull(),
		expiresAt: text("expires_at").notNull(),
		grantedBy: text("granted_by").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.organizationId,
				table.memberId,
				table.workspaceId,
				table.resourceId,
			],
		}),
	],
);

/** Review material only: deliberately outside the executable skill catalog. */
export const osWorkspaceSkillDraftProposals = sqliteTable(
	"os_workspace_skill_draft_proposals",
	{
		id: text("id").primaryKey().notNull(),
		organizationId: text("organization_id").notNull(),
		memberId: text("member_id").notNull(),
		workspaceId: text("workspace_id").notNull(),
		resourceId: text("resource_id").notNull(),
		skillId: text("skill_id").notNull(),
		sourceRevision: integer("source_revision").notNull(),
		baseContent: text("base_content").notNull(),
		baseFiles: text("base_files", { mode: "json" }).$type<Record<
			string,
			string
		> | null>(),
		content: text("content").notNull(),
		files: text("files", { mode: "json" }).$type<Record<
			string,
			string
		> | null>(),
		reason: text("reason").notNull(),
		payloadDigest: text("payload_digest").notNull(),
		status: text("status", { enum: ["pending", "withdrawn"] })
			.notNull()
			.default("pending"),
		withdrawnAt: text("withdrawn_at"),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		index("os_workspace_skill_draft_proposals_target_idx").on(
			table.organizationId,
			table.workspaceId,
			table.resourceId,
			table.createdAt,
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
export type OsGadgetRow = typeof osGadgets.$inferSelect;
export type NewOsGadgetRow = typeof osGadgets.$inferInsert;
export type OsGadgetRevisionRow = typeof osGadgetRevisions.$inferSelect;
export type NewOsGadgetRevisionRow = typeof osGadgetRevisions.$inferInsert;
export type OsGadgetCodeRow = typeof osGadgetCode.$inferSelect;
export type OsGadgetCodeBlobRow = typeof osGadgetCodeBlobs.$inferSelect;
export type OsBlueprintRow = typeof osBlueprints.$inferSelect;
export type NewOsBlueprintRow = typeof osBlueprints.$inferInsert;
export type OsBlueprintRevisionRow = typeof osBlueprintRevisions.$inferSelect;
export type NewOsBlueprintRevisionRow =
	typeof osBlueprintRevisions.$inferInsert;
export type OsGadgetExecutionRow = typeof osGadgetExecutions.$inferSelect;
export type NewOsGadgetExecutionRow = typeof osGadgetExecutions.$inferInsert;
export type OsCollaborationProposalRow =
	typeof osCollaborationProposals.$inferSelect;
export type NewOsCollaborationProposalRow =
	typeof osCollaborationProposals.$inferInsert;
