/** Skills, their runs and schedules. */
import type {
	MuscleMemoryKind,
	MuscleMemoryOrigin,
	SkillEntry,
	SkillUsageOutcome,
	skillEntries as d1SkillEntries,
	skillRunArtifacts as d1SkillRunArtifacts,
	skillUsageEvents as d1SkillUsageEvents,
} from "../../schema/cognitive";
import { apps, organizations } from "./access";
import { memoryDomains } from "./memory";
import { tedis } from "./tedis";
import { workItems } from "./work";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { OsDerivedAccessEnvelope } from "@tedix/api-contract/schemas/os-collaboration";
import type { SensitiveDataLatch } from "@tedix/api-contract/schemas/sensitive-data-latch";
import type { SkillRunCostSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import type { AuthorizedSkillReportDelivery } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const skillEntries = pgTable(
	"skill_entries",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		domainId: text("domain_id"),
		title: text("title").notNull(),
		slug: text("slug"),
		folderPath: text("folder_path"),
		description: text("description"),
		content: text("content").notNull(),
		files:
			jsonb("files").$type<
				NonNullable<(typeof d1SkillEntries.$inferSelect)["files"]>
			>(),
		inputSchema:
			jsonb("input_schema").$type<
				NonNullable<(typeof d1SkillEntries.$inferSelect)["inputSchema"]>
			>(),
		successCount: bigint("success_count", { mode: "number" })
			.notNull()
			.default(0),
		failureCount: bigint("failure_count", { mode: "number" })
			.notNull()
			.default(0),
		lastUsedAt: text("last_used_at"),
		avgDurationMs: bigint("avg_duration_ms", { mode: "number" }),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		scheduleSignInAuthor: jsonb("schedule_sign_in_author").$type<
			NonNullable<(typeof d1SkillEntries.$inferSelect)["scheduleSignInAuthor"]>
		>(),
		revisionReasoning: text("revision_reasoning"),
		supersedesId: text("supersedes_id"),
		sourceSkillId: text("source_skill_id"),
		sourceRevision: bigint("source_revision", { mode: "number" }),
		improvementAdoption: jsonb("improvement_adoption").$type<
			NonNullable<(typeof d1SkillEntries.$inferSelect)["improvementAdoption"]>
		>(),
		visibility: text("visibility")
			.$type<NonNullable<(typeof d1SkillEntries.$inferSelect)["visibility"]>>()
			.notNull()
			.default("private"),
		agentSkillsFormat: text("agent_skills_format"),
		r2Path: text("r2_path"),
		appId: text("app_id"),
		toolIds: jsonb("tool_ids").$type<string[]>(),
		mcpAppBindings:
			jsonb("mcp_app_bindings").$type<
				NonNullable<(typeof d1SkillEntries.$inferSelect)["mcpAppBindings"]>
			>(),
		summary: text("summary"),
		tags: jsonb("tags").$type<string[]>(),
		audience:
			jsonb("audience").$type<
				NonNullable<(typeof d1SkillEntries.$inferSelect)["audience"]>
			>(),
		preconditions:
			jsonb("preconditions").$type<NonNullable<SkillEntry["preconditions"]>>(),
		lifecycleState: text("lifecycle_state")
			.$type<NonNullable<SkillEntry["lifecycleState"]>>()
			.default("draft"),
		archivedFrom:
			jsonb("archived_from").$type<
				NonNullable<(typeof d1SkillEntries.$inferSelect)["archivedFrom"]>
			>(),
		reviewFlaggedAt: text("review_flagged_at"),
		reviewFlagReason: text("review_flag_reason"),
		paceLayer: text("pace_layer")
			.$type<NonNullable<(typeof d1SkillEntries.$inferSelect)["paceLayer"]>>()
			.notNull()
			.default("innovation"),
		proposedByTediId: text("proposed_by_tedi_id"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_skill_entries_tedi").on(t.tediId),
		index("idx_skill_entries_domain").on(t.domainId),
		index("idx_skill_entries_visibility").on(t.visibility),
		index("idx_skill_entries_org_domain").on(t.organizationId, t.domainId),
		index("idx_skill_entries_supersedes").on(t.supersedesId),
		index("idx_skill_entries_source_skill").on(t.sourceSkillId),
		index("idx_skill_entries_app").on(t.appId),
		index("idx_skill_entries_org_app").on(t.organizationId, t.appId),
		index("idx_skill_entries_org_folder").on(t.organizationId, t.folderPath),
		index("idx_skill_entries_org_visibility").on(
			t.organizationId,
			t.visibility,
		),
		uniqueIndex("uniq_skill_entries_org_slug").on(t.organizationId, t.slug),
		index("idx_skill_entries_lifecycle").on(t.lifecycleState),
		index("idx_skill_entries_pace_layer").on(t.paceLayer),
		index("idx_skill_entries_org_updated").on(
			t.organizationId,
			t.updatedAt,
			t.successCount,
			t.id,
		),
		index("idx_skill_entries_org_tedi_supersedes").on(
			t.organizationId,
			t.tediId,
			t.supersedesId,
			t.lifecycleState,
		),
		foreignKey({
			name: "skill_entries_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_entries_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_entries_domain_id_memory_domains_id_fk",
			columns: [t.domainId],
			foreignColumns: [memoryDomains.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_entries_source_skill_id_skill_entries_id_fk",
			columns: [t.sourceSkillId],
			foreignColumns: [t.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_entries_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const skillSavedVersions = pgTable(
	"skill_saved_versions",
	{
		skillId: text("skill_id")
			.notNull()
			.references(() => skillEntries.id, { onDelete: "cascade" }),
		organizationId: text("organization_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		content: text("content").notNull(),
		files:
			jsonb("files").$type<
				NonNullable<(typeof skillEntries.$inferSelect)["files"]>
			>(),
		revisionReasoning: text("revision_reasoning"),
		savedAt: text("saved_at"),
	},
	(t) => [primaryKey({ columns: [t.skillId, t.revision] })],
);

export const skillRunAdmissionDedup = pgTable(
	"skill_run_admission_dedup",
	{
		fingerprint: text("fingerprint").primaryKey(),
		runId: text("run_id").notNull(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_skill_run_admission_dedup_expires").on(t.expiresAt),
		index("idx_skill_run_admission_dedup_run").on(t.runId),
	],
);
/** Per-run subtotal, with its owner still available when the run is deleted. */
export const billingMeterSkillRunStorage = pgTable(
	"billing_meter_skill_run_storage",
	{
		runId: text("run_id")
			.primaryKey()
			.references(() => skillRuns.id, { onDelete: "cascade" }),
		organizationId: text("organization_id").notNull(),
		bytes: bigint("bytes", { mode: "number" }).notNull(),
	},
);

export const skillRunArtifacts = pgTable(
	"skill_run_artifacts",
	{
		id: text("id").primaryKey(),
		runId: text("run_id").notNull(),
		path: text("path").notNull(),
		mimeType: text("mime_type").notNull().default("application/json"),
		sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
		contentInline: text("content_inline"),
		contentR2Key: text("content_r2_key"),
		sha256: text("sha256"),
		attempt: bigint("attempt", { mode: "number" }).notNull().default(1),
		outcome: text("outcome")
			.$type<
				NonNullable<(typeof d1SkillRunArtifacts.$inferSelect)["outcome"]>
			>()
			.notNull()
			.default("success"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_skill_run_artifacts_path").on(t.runId, t.path),
		index("idx_skill_run_artifacts_run_size").on(t.runId, t.sizeBytes),
		index("idx_skill_run_artifacts_created").on(t.createdAt),
		foreignKey({
			name: "skill_run_artifacts_run_id_skill_runs_id_fk",
			columns: [t.runId],
			foreignColumns: [skillRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const skillRunEffectObservations = pgTable(
	"skill_run_effect_observations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		skillRunId: text("skill_run_id").notNull(),
		workItemId: text("work_item_id"),
		source: text("source", { enum: ["human_attestation"] })
			.notNull()
			.default("human_attestation"),
		observerUserId: text("observer_user_id").notNull(),
		observedState: text("observed_state", {
			enum: ["confirmed", "contradicted", "uncertain"],
		}).notNull(),
		evidenceRef: text("evidence_ref").notNull(),
		effectNote: text("effect_note").notNull(),
		observedAt: text("observed_at").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("idx_skill_run_effect_observations_org_run").on(
			t.organizationId,
			t.skillRunId,
			t.createdAt,
		),
		uniqueIndex("uniq_skill_run_effect_observation_user_ref").on(
			t.organizationId,
			t.skillRunId,
			t.observerUserId,
			t.evidenceRef,
		),
		foreignKey({
			name: "skill_run_effect_observations_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_run_effect_observations_skill_run_id_skill_runs_id_fk",
			columns: [t.skillRunId],
			foreignColumns: [skillRuns.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_run_effect_observations_work_item_id_work_items_id_fk",
			columns: [t.workItemId],
			foreignColumns: [workItems.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const skillRuns = pgTable(
	"skill_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		skillId: text("skill_id").notNull(),
		tediId: text("tedi_id").notNull(),
		workflowInstanceId: text("workflow_instance_id").notNull(),
		executionEpoch: bigint("execution_epoch", { mode: "number" })
			.notNull()
			.default(0),
		restartRequestedAt: text("restart_requested_at"),
		restartCommandId: text("restart_command_id"),
		workflowRetiredAt: text("workflow_retired_at"),
		runtimeEnvironment: text("runtime_environment", {
			enum: ["development", "staging", "production"],
		}).notNull(),
		lastReconciledAt: text("last_reconciled_at"),
		status: text("status", {
			enum: [
				"queued",
				"running",
				"paused",
				"completed",
				"failed",
				"canceled",
				"skipped",
			],
		})
			.notNull()
			.default("queued"),
		params: jsonb("params").$type<Record<string, JsonValue>>(),
		result: jsonb("result").$type<JsonValue>(),
		error: text("error"),
		resourceAccessEnvelope: jsonb(
			"resource_access_envelope",
		).$type<OsDerivedAccessEnvelope>(),
		capabilityManifest: jsonb("capability_manifest").$type<
			Record<string, JsonValue>
		>(),
		costSummary: jsonb("cost_summary").$type<SkillRunCostSummary>(),
		workflowSource: text("workflow_source"),
		workflowSourceHash: text("workflow_source_hash"),
		skillDoc: text("skill_doc"),
		skillRevision: bigint("skill_revision", { mode: "number" }).notNull(),
		skillSlug: text("skill_slug"),
		startedAt: text("started_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		completedAt: text("completed_at"),
		pausedAt: text("paused_at"),
		createdBy: text("created_by"),
		certification: boolean("certification").default(false),
		workItemId: text("work_item_id"),
		originTediRunId: text("origin_tedi_run_id"),
		sensitiveDataLatch: jsonb(
			"sensitive_data_latch",
		).$type<SensitiveDataLatch>(),
	},
	(t) => [
		index("idx_skill_runs_completed").on(t.completedAt),
		index("idx_skill_runs_org_work_environment").on(
			t.organizationId,
			t.workItemId,
			t.runtimeEnvironment,
		),
		index("idx_skill_runs_org_status").on(t.organizationId, t.status),
		index("idx_skill_runs_org_id").on(t.organizationId, t.id),
		index("idx_skill_runs_skill").on(t.skillId),
		index("idx_skill_runs_tedi_started").on(t.tediId, t.startedAt),
		index("idx_skill_runs_reconcile").on(
			t.runtimeEnvironment,
			t.lastReconciledAt,
		),
		uniqueIndex("uniq_skill_runs_workflow_instance").on(t.workflowInstanceId),
		foreignKey({
			name: "skill_runs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_runs_skill_id_skill_entries_id_fk",
			columns: [t.skillId],
			foreignColumns: [skillEntries.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_runs_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("idx_skill_runs_reconcile_pending")
			.on(
				t.runtimeEnvironment,
				sql`COALESCE(last_reconciled_at, started_at)`,
				t.startedAt,
			)
			.where(
				sql`((workflow_retired_at IS NULL) AND ((status = ANY (ARRAY['queued'::text, 'running'::text, 'paused'::text])) OR (restart_requested_at IS NOT NULL) OR ((status = 'failed'::text) AND ((translate(error, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'::text, 'abcdefghijklmnopqrstuvwxyz'::text) ~~ like_escape('workflow_admission_create_failed:%'::text, ''::text)) OR (translate(error, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'::text, 'abcdefghijklmnopqrstuvwxyz'::text) ~~ like_escape('workflow_admission_pending:%'::text, ''::text))))))`,
			),
	],
);
export const skillSchedules = pgTable(
	"skill_schedules",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		skillId: text("skill_id").notNull(),
		tediId: text("tedi_id").notNull(),
		cron: text("cron").notNull(),
		params: jsonb("params").$type<Record<string, JsonValue>>().notNull(),
		reportDelivery:
			jsonb("report_delivery").$type<AuthorizedSkillReportDelivery>(),
		enabled: boolean("enabled").notNull().default(true),
		nextFireAt: text("next_fire_at").notNull(),
		lastFireAt: text("last_fire_at"),
		lastRunId: text("last_run_id"),
		lastError: text("last_error"),
		lastBudgetBlockedAt: text("last_budget_blocked_at"),
		lastBudgetBlockedReason: text("last_budget_blocked_reason"),
		lastBudgetResetAt: text("last_budget_reset_at"),
		lastBudgetAdmissionClass: text("last_budget_admission_class").$type<
			"background" | "governed_learning"
		>(),
		/** Who hears of failures instead of the usual person, until `coverUntil`. */
		coverUserId: text("cover_user_id"),
		coverUntil: text("cover_until"),
		coverSetBy: text("cover_set_by"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_skill_schedules_skill").on(t.skillId),
		index("idx_skill_schedules_due").on(t.enabled, t.nextFireAt),
		index("idx_skill_schedules_org").on(t.organizationId),
		index("idx_skill_schedules_tedi").on(t.tediId),
		foreignKey({
			name: "skill_schedules_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_schedules_skill_id_skill_entries_id_fk",
			columns: [t.skillId],
			foreignColumns: [skillEntries.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_schedules_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const skillUsageEvents = pgTable(
	"skill_usage_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		skillId: text("skill_id").notNull(),
		runId: text("run_id").notNull(),
		executionEpoch: bigint("execution_epoch", { mode: "number" })
			.notNull()
			.default(0),
		source: text("source")
			.$type<NonNullable<(typeof d1SkillUsageEvents.$inferSelect)["source"]>>()
			.notNull(),
		outcome: text("outcome").$type<SkillUsageOutcome>().notNull(),
		error: text("error"),
		startedAt: text("started_at"),
		finishedAt: text("finished_at"),
		durationMs: bigint("duration_ms", { mode: "number" }),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_skill_usage_events_run").on(t.runId, t.executionEpoch),
		index("idx_skill_usage_events_skill_outcome").on(t.skillId, t.outcome),
		index("idx_skill_usage_events_tedi_created").on(t.tediId, t.createdAt),
		index("idx_skill_usage_events_org_created").on(
			t.organizationId,
			t.createdAt,
		),
		index("idx_skill_usage_events_created").on(t.createdAt),
		foreignKey({
			name: "skill_usage_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_usage_events_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "skill_usage_events_skill_id_skill_entries_id_fk",
			columns: [t.skillId],
			foreignColumns: [skillEntries.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const skillWorkflowSources = pgTable(
	"skill_workflow_sources",
	{
		skillId: text("skill_id").notNull(),
		sha256: text("sha256").notNull(),
		workflowSource: text("workflow_source").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.skillId, t.sha256] }),
		foreignKey({
			name: "skill_workflow_sources_skill_id_skill_entries_id_fk",
			columns: [t.skillId],
			foreignColumns: [skillEntries.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediMuscleMemory = pgTable(
	"tedi_muscle_memory",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		organizationId: text("organization_id").notNull(),
		kind: text("kind").$type<MuscleMemoryKind>().notNull(),
		name: text("name").notNull(),
		description: text("description"),
		r2Path: text("r2_path"),
		usageCount: bigint("usage_count", { mode: "number" }).notNull().default(0),
		successCount: bigint("success_count", { mode: "number" })
			.notNull()
			.default(0),
		failureCount: bigint("failure_count", { mode: "number" })
			.notNull()
			.default(0),
		lastUsedAt: text("last_used_at"),
		origin: text("origin").$type<MuscleMemoryOrigin>().notNull(),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		sourceSkillId: text("source_skill_id"),
		codeModule: text("code_module"),
		allowedNamespaces: jsonb("allowed_namespaces").$type<string[]>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_muscle_memory_org").on(t.organizationId),
		index("idx_muscle_memory_kind").on(t.kind),
		index("idx_muscle_memory_origin").on(t.origin),
		index("idx_muscle_memory_source_skill").on(t.sourceSkillId),
		uniqueIndex("idx_muscle_memory_tedi_name").on(t.tediId, t.name),
		foreignKey({
			name: "tedi_muscle_memory_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_muscle_memory_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_muscle_memory_source_skill_id_skill_entries_id_fk",
			columns: [t.sourceSkillId],
			foreignColumns: [skillEntries.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
