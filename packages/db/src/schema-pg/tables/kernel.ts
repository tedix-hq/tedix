/** Home conversations, runs, requests and coordination. */
import {
	TEDI_RUNTIME_BACKEND_VALUES,
	TEDI_RUNTIME_EVENT_KIND_VALUES,
	TEDI_RUN_STATUS_VALUES,
} from "../../schema/cognitive-runtime-enums";
import type { KERNEL_HOME_APPROVAL_MIRROR_STATUS_VALUES } from "../../schema/kernel-child-run-coordination";
import { organizations } from "./access";
import { orgCapabilities } from "./mcp";
import { tediApprovalRequests, tediArtifacts, tedis } from "./tedis";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { KernelRequestSnapshot } from "@tedix/api-contract/schemas/kernel-request";
import type { SensitiveDataLatch } from "@tedix/api-contract/schemas/sensitive-data-latch";
import { sql } from "drizzle-orm";
import {
	bigint,
	doublePrecision,
	foreignKey,
	index,
	jsonb,
	pgTable,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const chatDispatchIdempotency = pgTable(
	"chat_dispatch_idempotency",
	{
		idempotencyKey: text("idempotency_key").primaryKey(),
		tediId: text("tedi_id").notNull(),
		organizationId: text("organization_id"),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id"),
		status: text("status").notNull().default("queued"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		mappedAt: text("mapped_at"),
	},
	(t) => [
		index("idx_chat_dispatch_idem_tedi_convo").on(
			t.tediId,
			t.conversationId,
			t.createdAt,
		),
		index("idx_chat_dispatch_idem_run").on(t.tediId, t.runId),
		index("idx_chat_dispatch_idem_created").on(t.createdAt),
	],
);
export const kernelConversationArtifactPins = pgTable(
	"kernel_conversation_artifact_pins",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		artifactId: text("artifact_id").notNull(),
		replayName: text("replay_name").notNull(),
		revisionDigest: text("revision_digest").notNull(),
		artifactUri: text("artifact_uri").notNull(),
		artifactName: text("artifact_name").notNull(),
		artifactKind: text("artifact_kind").notNull(),
		mimeType: text("mime_type"),
		attachedByType: text("attached_by_type")
			.$type<
				| "user"
				| "tedi"
				| "service"
				| "external_agent"
				| "api_key"
				| "m2m"
				| "anonymous"
				| "kernel"
			>()
			.notNull(),
		attachedById: text("attached_by_id").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_kernel_conversation_artifact_pin_name").on(
			t.organizationId,
			t.conversationId,
			t.replayName,
		),
		uniqueIndex("uniq_kernel_conversation_artifact_pin_revision").on(
			t.organizationId,
			t.conversationId,
			t.artifactId,
			t.revisionDigest,
		),
		index("idx_kernel_conversation_artifact_pin_conversation").on(
			t.organizationId,
			t.conversationId,
			t.createdAt,
		),
		foreignKey({
			name: "kernel_conversation_artifact_pins_organization_id_organizations",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_conversation_artifact_pins_artifact_id_tedi_artifacts_id",
			columns: [t.artifactId],
			foreignColumns: [tediArtifacts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelConversationCapabilities = pgTable(
	"kernel_conversation_capabilities",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		capabilityId: text("capability_id").notNull(),
		replayName: text("replay_name").notNull(),
		attachedByType: text("attached_by_type")
			.$type<
				| "user"
				| "tedi"
				| "service"
				| "external_agent"
				| "api_key"
				| "m2m"
				| "anonymous"
				| "kernel"
			>()
			.notNull(),
		attachedById: text("attached_by_id").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_kernel_conversation_capability_name").on(
			t.organizationId,
			t.conversationId,
			t.replayName,
		),
		uniqueIndex("uniq_kernel_conversation_capability_target").on(
			t.organizationId,
			t.conversationId,
			t.capabilityId,
		),
		index("idx_kernel_conversation_capability_conversation").on(
			t.organizationId,
			t.conversationId,
			t.createdAt,
		),
		foreignKey({
			name: "kernel_conversation_capabilities_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_conversation_capabilities_capability_id_org_capabilities",
			columns: [t.capabilityId],
			foreignColumns: [orgCapabilities.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelConversationGrants = pgTable(
	"kernel_conversation_grants",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		granteeDescopeUserId: text("grantee_descope_user_id").notNull(),
		access: text("access", { enum: ["read", "edit", "owner"] }).notNull(),
		createdByDescopeUserId: text("created_by_descope_user_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_kernel_conversation_grants_user").on(
			t.organizationId,
			t.granteeDescopeUserId,
		),
		uniqueIndex("idx_kernel_conversation_grants_unique_user").on(
			t.organizationId,
			t.conversationId,
			t.granteeDescopeUserId,
		),
		foreignKey({
			name: "kernel_conversation_grants_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelConversationSessionPolicies = pgTable(
	"kernel_conversation_session_policies",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		scopeKey: text("scope_key").notNull(),
		effect: text("effect").$type<"allow">().notNull(),
		grantedByType: text("granted_by_type")
			.$type<"user" | "external_agent" | "api_key" | "service">()
			.notNull(),
		grantedById: text("granted_by_id").notNull(),
		reason: text("reason"),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at"),
	},
	(t) => [
		uniqueIndex("uniq_kernel_conversation_session_policy_scope").on(
			t.organizationId,
			t.conversationId,
			t.scopeKey,
		),
		index("idx_kernel_conversation_session_policy_conversation").on(
			t.organizationId,
			t.conversationId,
			t.createdAt,
		),
		foreignKey({
			name: "kernel_conversation_session_policies_organization_id_organizati",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelConversations = pgTable(
	"kernel_conversations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		title: text("title"),
		titleSource: text("title_source", {
			enum: ["rename", "autoTitle", "provisional"],
		}),
		channel: text("channel"),
		origin: text("origin", { enum: ["human", "agent"] })
			.notNull()
			.default("human"),
		workspaceId: text("workspace_id"),
		workpieceKind: text("workpiece_kind", { enum: ["gadget", "output"] }),
		workpieceId: text("workpiece_id"),
		lastMessageAt: text("last_message_at").notNull(),
		messageCount: bigint("message_count", { mode: "number" })
			.notNull()
			.default(0),
		deletedAt: text("deleted_at"),
		archivedAt: text("archived_at"),
		pinnedAt: text("pinned_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("idx_kernel_conversations_org_conversation").on(
			t.organizationId,
			t.conversationId,
		),
		index("idx_kernel_conversations_org_last_message").on(
			t.organizationId,
			t.lastMessageAt,
			t.conversationId,
		),
		index("idx_kernel_conversations_org_workspace_last_message").on(
			t.organizationId,
			t.workspaceId,
			t.lastMessageAt,
			t.conversationId,
		),
		foreignKey({
			name: "kernel_conversations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelHomeApprovalMirrors = pgTable(
	"kernel_home_approval_mirrors",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		parentConversationId: text("parent_conversation_id").notNull(),
		childRunId: text("child_run_id").notNull(),
		approvalRequestId: text("approval_request_id").notNull(),
		delegatedTediId: text("delegated_tedi_id"),
		status: text("status")
			.$type<(typeof KERNEL_HOME_APPROVAL_MIRROR_STATUS_VALUES)[number]>()
			.notNull()
			.default("pending"),
		blockedAt: text("blocked_at").notNull(),
		escalateAt: bigint("escalate_at", { mode: "number" }).notNull(),
		escalatedAt: text("escalated_at"),
		clearedAt: text("cleared_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_kernel_home_approval_mirrors_child").on(
			t.organizationId,
			t.parentConversationId,
			t.childRunId,
		),
		foreignKey({
			name: "kernel_home_approval_mirrors_organization_id_organizations_id_f",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_home_approval_mirrors_approval_request_id_tedi_approval_",
			columns: [t.approvalRequestId],
			foreignColumns: [tediApprovalRequests.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_home_approval_mirrors_delegated_tedi_id_tedis_id_fk",
			columns: [t.delegatedTediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const kernelRuntimeEvents = pgTable(
	"kernel_runtime_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		kind: text("kind", { enum: TEDI_RUNTIME_EVENT_KIND_VALUES }).notNull(),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id"),
		messageId: text("message_id"),
		causeEventId: text("cause_event_id"),
		delegatedTediId: text("delegated_tedi_id"),
		childRunId: text("child_run_id"),
		sequence: bigint("sequence", { mode: "number" }),
		delta: text("delta"),
		payload: jsonb("payload").$type<Record<string, JsonValue>>(),
		runtimeBackend: text("runtime_backend", {
			enum: TEDI_RUNTIME_BACKEND_VALUES,
		})
			.notNull()
			.default("custom"),
		runtimeExternalId: text("runtime_external_id"),
		runtimeExternalUrl: text("runtime_external_url"),
		runtimeMetadata:
			jsonb("runtime_metadata").$type<Record<string, JsonValue>>(),
		traceId: text("trace_id"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		// D1's indexed projection can arrive via core-copy; Postgres uses its own timestamp predicate.
		assistantReplyJulian: doublePrecision("assistant_reply_julian"),
	},
	(t) => [
		index("idx_kernel_runtime_events_created").on(t.createdAt),
		index("idx_kernel_runtime_events_org_created").on(
			t.organizationId,
			t.createdAt,
		),
		index("idx_kernel_runtime_events_conversation_created").on(
			t.organizationId,
			t.conversationId,
			t.createdAt,
		),
		index("idx_kernel_runtime_events_conversation_run_created").on(
			t.organizationId,
			t.conversationId,
			t.runId,
			t.createdAt,
			t.id,
		),
		index("idx_kernel_runtime_events_run_created").on(
			t.organizationId,
			t.runId,
			t.createdAt,
			t.id,
		),
		index("idx_kernel_runtime_events_run_created_reply")
			.on(
				t.organizationId,
				t.runId,
				t.conversationId,
				t.messageId,
				t.createdAt,
				t.id,
			)
			.where(sql`${t.kind} = 'message.completed'`),
		index("idx_kernel_runtime_events_delegated_tedi").on(t.delegatedTediId),
		foreignKey({
			name: "kernel_runtime_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_runtime_events_delegated_tedi_id_tedis_id_fk",
			columns: [t.delegatedTediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const kernelRuntimeRuns = pgTable(
	"kernel_runtime_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		status: text("status", { enum: TEDI_RUN_STATUS_VALUES })
			.notNull()
			.default("queued"),
		inputMessageId: text("input_message_id"),
		outputMessageId: text("output_message_id"),
		delegatedTediId: text("delegated_tedi_id"),
		childRunId: text("child_run_id"),
		childConversationId: text("child_conversation_id"),
		progressValue: bigint("progress_value", { mode: "number" }),
		progressLabel: text("progress_label"),
		progressDetail: text("progress_detail"),
		latestEventKind: text("latest_event_kind", {
			enum: TEDI_RUNTIME_EVENT_KIND_VALUES,
		}),
		latestEventAt: text("latest_event_at"),
		preview: text("preview"),
		runtimeBackend: text("runtime_backend", {
			enum: TEDI_RUNTIME_BACKEND_VALUES,
		})
			.notNull()
			.default("custom"),
		runtimeExternalId: text("runtime_external_id"),
		runtimeExternalUrl: text("runtime_external_url"),
		runtimeMetadata:
			jsonb("runtime_metadata").$type<Record<string, JsonValue>>(),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		workItemId: text("work_item_id"),
		targetTediId: text("target_tedi_id"),
		startedAt: text("started_at"),
		completedAt: text("completed_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		outputRevisionId: text("output_revision_id"),
		sensitiveDataLatch: jsonb(
			"sensitive_data_latch",
		).$type<SensitiveDataLatch>(),
	},
	(t) => [
		index("idx_kernel_runtime_runs_work_item").on(
			t.organizationId,
			t.workItemId,
			t.updatedAt,
		),
		index("idx_kernel_runtime_runs_target_tedi").on(
			t.organizationId,
			t.status,
			t.targetTediId,
			t.updatedAt,
		),
		index("idx_kernel_runtime_runs_conversation_updated").on(
			t.organizationId,
			t.conversationId,
			t.updatedAt,
		),
		index("idx_kernel_runtime_runs_status_updated").on(
			t.organizationId,
			t.status,
			t.updatedAt,
		),
		index("idx_kernel_runtime_runs_child").on(t.delegatedTediId, t.childRunId),
		index("idx_kernel_runtime_runs_org_child").on(
			t.organizationId,
			t.childRunId,
		),
		index("idx_kernel_runtime_runs_org_output_revision").on(
			t.organizationId,
			t.outputRevisionId,
		),
		index("idx_kernel_runtime_runs_org_updated").on(
			t.organizationId,
			t.updatedAt,
		),
		foreignKey({
			name: "kernel_runtime_runs_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "kernel_runtime_runs_delegated_tedi_id_tedis_id_fk",
			columns: [t.delegatedTediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const kernelToolResults = pgTable(
	"kernel_tool_results",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		conversationId: text("conversation_id").notNull(),
		runId: text("run_id"),
		sourceKind: text("source_kind", {
			enum: ["direct_read", "approved_write"],
		}).notNull(),
		sourceId: text("source_id").notNull(),
		objectKey: text("object_key").notNull(),
		sha256: text("sha256").notNull(),
		byteSize: bigint("byte_size", { mode: "number" }).notNull(),
		contentType: text("content_type").notNull().default("application/json"),
		createdAt: text("created_at").notNull(),
		expiresAt: text("expires_at").notNull(),
		evictedAt: text("evicted_at"),
		evictionReason: text("eviction_reason", {
			enum: ["expired", "count", "bytes", "conversation_deleted"],
		}),
	},
	(t) => [
		uniqueIndex("uniq_kernel_tool_results_object_key").on(t.objectKey),
		uniqueIndex("uniq_kernel_tool_results_source").on(
			t.organizationId,
			t.sourceKind,
			t.sourceId,
		),
		index("idx_kernel_tool_results_conversation_active").on(
			t.organizationId,
			t.conversationId,
			t.evictedAt,
			t.createdAt,
			t.id,
		),
		index("idx_kernel_tool_results_cleanup").on(t.evictedAt, t.expiresAt, t.id),
		index("idx_kernel_tool_results_digest").on(
			t.organizationId,
			t.conversationId,
			t.sha256,
		),
		foreignKey({
			name: "kernel_tool_results_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelWakeQueue = pgTable(
	"kernel_wake_queue",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		parentConversationId: text("parent_conversation_id").notNull(),
		childRunId: text("child_run_id").notNull(),
		childStatus: text("child_status").notNull(),
		queuedAt: text("queued_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		ackedAt: text("acked_at"),
		wakeKind: text("wake_kind").notNull().default("child_completed"),
	},
	(t) => [
		index("idx_kernel_wake_queue_org_acked").on(
			t.organizationId,
			t.ackedAt,
			t.queuedAt,
		),
		index("idx_kernel_wake_queue_conversation").on(
			t.organizationId,
			t.parentConversationId,
			t.ackedAt,
		),
		foreignKey({
			name: "kernel_wake_queue_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelRequestEvents = pgTable(
	"kernel_request_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerUserId: text("owner_user_id").notNull(),
		requestId: text("request_id").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		snapshot: jsonb("snapshot").$type<KernelRequestSnapshot>().notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("kernel_request_events_version_unique").on(
			t.requestId,
			t.version,
		),
		index("kernel_request_events_created_idx").on(t.createdAt),
		foreignKey({
			name: "kernel_request_events_request_id_kernel_requests_id_fk",
			columns: [t.requestId],
			foreignColumns: [kernelRequests.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const kernelRequests = pgTable(
	"kernel_requests",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		ownerUserId: text("owner_user_id").notNull(),
		sourceKind: text("source_kind", {
			enum: ["home", "agent_session_request", "work_attempt"],
		}).notNull(),
		sourceId: text("source_id").notNull(),
		conversationId: text("conversation_id"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		snapshot: jsonb("snapshot").$type<KernelRequestSnapshot>().notNull(),
		nextOwner: text("next_owner").notNull(),
		nextAction: text("next_action").notNull(),
		nextDueAt: text("next_due_at"),
		lastEventId: text("last_event_id").notNull(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("kernel_requests_source_unique").on(
			t.organizationId,
			t.ownerUserId,
			t.sourceKind,
			t.sourceId,
		),
		index("kernel_requests_due_idx").on(t.organizationId, t.nextDueAt),
		index("kernel_requests_global_due_idx").on(t.nextDueAt, t.organizationId),
		index("kernel_requests_updated_idx").on(t.organizationId, t.updatedAt),
		foreignKey({
			name: "kernel_requests_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
