/** Memory facts, entities, graph projection and retrieval benchmarks. */
import type { knowledgeEntries as d1KnowledgeEntries } from "../../schema/cognitive";
import type {
	GraphProjectionEntityKind,
	GraphProjectionMaintenanceEnvironment,
	GraphProjectionMaintenanceOperation,
	GraphProjectionMaintenanceStatus,
	GraphProjectionOperation,
	GraphProjectionReadinessState,
	GraphProjectionRepairPhase,
} from "../../schema/graph-projection";
import type {
	GraphBenchmarkAggregateMetrics,
	GraphBenchmarkCaseMetrics,
	GraphBenchmarkClaimSupport,
	GraphBenchmarkEdge,
	GraphBenchmarkGraduationGates,
	GraphBenchmarkPath,
	GraphBenchmarkProjectionSnapshot,
} from "../../schema/graph-retrieval-benchmarks";
import type {
	MemoryEntityActorType,
	MemoryEntityResolutionInverse,
	MemoryEntityResolutionOperation,
	MemoryEntityType,
} from "../../schema/memory-entities";
import {
	FACT_PRIORITIES,
	FACT_VISIBILITIES,
	MEMORY_REVIEW_STATUSES,
	MEMORY_SCOPES,
	MEMORY_USE_POLICIES,
} from "../../schema/memory-fact-policy";
import type { ExpertiseLevel } from "../../schema/tedi-expertise";
import { organizations } from "./access";
import { tedis } from "./tedis";
import { MEMORY_FACT_TYPES } from "@tedix/api-contract/constants/enums";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	DecisionGraphEdgeKind,
	DecisionGraphNodeKind,
} from "@tedix/api-contract/schemas/decision-graph";
import type {
	DecisionDelayedOutcome,
	DecisionExposureInput,
	DecisionOutcome,
	DecisionSnapshot,
} from "@tedix/api-contract/schemas/decision-learning";
import type { MemoryPolicyOverrides } from "@tedix/api-contract/schemas/memory-policy";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	doublePrecision,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const decisionEdges = pgTable(
	"decision_edges",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		fromKind: text("from_kind").$type<DecisionGraphNodeKind>().notNull(),
		fromId: text("from_id").notNull(),
		kind: text("kind").$type<DecisionGraphEdgeKind>().notNull(),
		toKind: text("to_kind").$type<DecisionGraphNodeKind>().notNull(),
		toId: text("to_id").notNull(),
		source: text("source").notNull(),
		confidence: doublePrecision("confidence").notNull().default(1),
		evidenceRef: text("evidence_ref"),
		note: text("note"),
		occurredAt: text("occurred_at").notNull(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("uq_decision_edges_org_from_kind_to").on(
			t.orgId,
			t.fromId,
			t.fromKind,
			t.kind,
			t.toId,
			t.toKind,
		),
		index("idx_decision_edges_org_to_kind").on(t.orgId, t.toId, t.kind),
		foreignKey({
			name: "decision_edges_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const decisionExposures = pgTable(
	"decision_exposures",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actorId: text("actor_id").notNull(),
		cardId: text("card_id").notNull(),
		sessionId: text("session_id").notNull(),
		classId: text("class_id").notNull(),
		snapshot: jsonb("snapshot").$type<DecisionSnapshot>().notNull(),
		context: jsonb("context").$type<DecisionExposureInput>().notNull(),
		occurredAt: text("occurred_at").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_decision_exposure_org_actor_event").on(
			t.organizationId,
			t.actorId,
			t.id,
		),
		index("idx_decision_exposure_org_actor_card").on(
			t.organizationId,
			t.actorId,
			t.cardId,
		),
		index("idx_decision_exposure_expiry").on(t.expiresAt),
		foreignKey({
			name: "decision_exposures_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const decisionOutcomeLabels = pgTable(
	"decision_outcome_labels",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actorId: text("actor_id").notNull(),
		cardId: text("card_id").notNull(),
		classId: text("class_id").notNull(),
		window: text("window", { enum: ["immediate", "day_1", "day_7"] }).notNull(),
		outcome: jsonb("outcome").$type<DecisionOutcome>().notNull(),
		delayed: jsonb("delayed").$type<DecisionDelayedOutcome>(),
		observedAt: text("observed_at").notNull(),
		dueAt: text("due_at").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_decision_label_org_actor_receipt_window").on(
			t.organizationId,
			t.actorId,
			t.cardId,
			t.window,
			t.id,
		),
		index("idx_decision_label_org_class").on(
			t.organizationId,
			t.actorId,
			t.classId,
			t.window,
		),
		index("idx_decision_label_due").on(t.window, t.dueAt),
		index("idx_decision_label_expiry").on(t.expiresAt),
		foreignKey({
			name: "decision_outcome_labels_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const graphProjectionConsumers = pgTable(
	"graph_projection_consumers",
	{
		organizationId: text("organization_id").primaryKey(),
		lastProjectedSequence: bigint("last_projected_sequence", { mode: "number" })
			.notNull()
			.default(0),
		leaseToken: text("lease_token"),
		leaseUntil: text("lease_until"),
		lastSuccessAt: text("last_success_at"),
		lastError: text("last_error"),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [index("idx_graph_projection_consumers_lease").on(t.leaseUntil)],
);
export const graphProjectionMaintenanceRuns = pgTable(
	"graph_projection_maintenance_runs",
	{
		id: text("id").primaryKey(),
		runtimeEnvironment: text("runtime_environment")
			.$type<GraphProjectionMaintenanceEnvironment>()
			.notNull(),
		organizationId: text("organization_id").notNull(),
		operation: text("operation")
			.$type<GraphProjectionMaintenanceOperation>()
			.notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		requestFingerprint: text("request_fingerprint").notNull(),
		workflowId: text("workflow_id").notNull().unique(),
		status: text("status")
			.$type<GraphProjectionMaintenanceStatus>()
			.notNull()
			.default("queued"),
		result: jsonb("result").$type<Record<string, JsonValue>>(),
		error: text("error"),
		cancelReason: text("cancel_reason"),
		cancelRequestedAt: text("cancel_requested_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		startedAt: text("started_at"),
		completedAt: text("completed_at"),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uq_graph_projection_maintenance_org_idempotency").on(
			t.runtimeEnvironment,
			t.organizationId,
			t.idempotencyKey,
		),
		index("idx_graph_projection_maintenance_org_status").on(
			t.runtimeEnvironment,
			t.organizationId,
			t.status,
			t.updatedAt,
		),
		index("idx_graph_projection_maintenance_status_updated").on(
			t.runtimeEnvironment,
			t.status,
			t.updatedAt,
			t.id,
		),
	],
);
export const graphProjectionOutbox = pgTable(
	"graph_projection_outbox",
	{
		sequence: bigint("sequence", { mode: "number" })
			.generatedByDefaultAsIdentity()
			.primaryKey(),
		eventId: text("event_id").notNull().unique(),
		organizationId: text("organization_id").notNull(),
		entityKind: text("entity_kind")
			.$type<GraphProjectionEntityKind>()
			.notNull(),
		entityId: text("entity_id").notNull(),
		operation: text("operation").$type<GraphProjectionOperation>().notNull(),
		payload: jsonb("payload").$type<Record<string, JsonValue>>(),
		schemaVersion: bigint("schema_version", { mode: "number" })
			.notNull()
			.default(1),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(0),
		nextAttemptAt: text("next_attempt_at"),
		lastError: text("last_error"),
		poisonedAt: text("poisoned_at"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_graph_projection_outbox_org_sequence").on(
			t.organizationId,
			t.sequence,
		),
		index("idx_graph_projection_outbox_entity").on(
			t.organizationId,
			t.entityKind,
			t.entityId,
			t.sequence,
		),
		index("idx_graph_projection_outbox_retry").on(
			t.poisonedAt,
			t.nextAttemptAt,
			t.sequence,
		),
	],
);
export const graphProjectionReadiness = pgTable(
	"graph_projection_readiness",
	{
		organizationId: text("organization_id").primaryKey(),
		state: text("state")
			.$type<GraphProjectionReadinessState>()
			.notNull()
			.default("disabled"),
		reason: text("reason"),
		projectionEpoch: text("projection_epoch"),
		persistedWatermark: bigint("persisted_watermark", { mode: "number" })
			.notNull()
			.default(0),
		gdsWatermark: bigint("gds_watermark", { mode: "number" })
			.notNull()
			.default(0),
		gdsEpoch: text("gds_epoch"),
		nodeMismatchCount: bigint("node_mismatch_count", { mode: "number" }),
		edgeMismatchCount: bigint("edge_mismatch_count", { mode: "number" }),
		lifecycleMismatchCount: bigint("lifecycle_mismatch_count", {
			mode: "number",
		}),
		repairId: text("repair_id"),
		repairPhase: text("repair_phase").$type<GraphProjectionRepairPhase>(),
		repairCursor: text("repair_cursor"),
		repairHighWater: bigint("repair_high_water", { mode: "number" }),
		repairStartedAt: text("repair_started_at"),
		lastCertifiedAt: text("last_certified_at"),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("idx_graph_projection_readiness_state").on(t.state, t.updatedAt),
	],
);
export const knowledgeEntries = pgTable(
	"knowledge_entries",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		domainId: text("domain_id"),
		title: text("title").notNull(),
		content: text("content").notNull(),
		entryType: text("entry_type")
			.$type<
				NonNullable<(typeof d1KnowledgeEntries.$inferSelect)["entryType"]>
			>()
			.notNull(),
		sourceFactIds: jsonb("source_fact_ids").$type<string[]>(),
		sourceCount: bigint("source_count", { mode: "number" })
			.notNull()
			.default(0),
		confidence: doublePrecision("confidence").notNull().default(0.8),
		revision: bigint("revision", { mode: "number" }).notNull().default(1),
		revisionReasoning: text("revision_reasoning"),
		supersedesId: text("supersedes_id"),
		visibility: text("visibility")
			.$type<
				NonNullable<(typeof d1KnowledgeEntries.$inferSelect)["visibility"]>
			>()
			.notNull()
			.default("private"),
		tags: jsonb("tags").$type<
			NonNullable<(typeof d1KnowledgeEntries.$inferSelect)["tags"]>
		>(),
		lastValidatedAt: text("last_validated_at"),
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
		index("idx_knowledge_entries_tedi").on(t.tediId),
		index("idx_knowledge_entries_domain").on(t.domainId),
		index("idx_knowledge_entries_type").on(t.entryType),
		index("idx_knowledge_entries_visibility").on(t.visibility),
		index("idx_knowledge_entries_org_domain").on(t.organizationId, t.domainId),
		index("idx_knowledge_entries_supersedes").on(t.supersedesId),
		foreignKey({
			name: "knowledge_entries_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "knowledge_entries_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "knowledge_entries_domain_id_memory_domains_id_fk",
			columns: [t.domainId],
			foreignColumns: [memoryDomains.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);
export const memoryDomains = pgTable(
	"memory_domains",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		parentId: text("parent_id"),
		description: text("description"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_domain_org_name").on(t.organizationId, t.name),
		index("idx_memory_domains_parent").on(t.parentId),
		foreignKey({
			name: "memory_domains_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const memoryEdgeOrgCounts = pgTable(
	"memory_edge_org_counts",
	{
		organizationId: text("organization_id").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		foreignKey({
			name: "memory_edge_org_counts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const memoryEdges = pgTable(
	"memory_edges",
	{
		id: text("id").primaryKey(),
		sourceFactId: text("source_fact_id").notNull(),
		targetFactId: text("target_fact_id").notNull(),
		relationType: text("relation_type", {
			enum: [
				"caused_by",
				"contradicts",
				"supersedes",
				"applies_to",
				"learned_from",
				"requires",
				"related_to",
				"promoted_from",
			],
		}).notNull(),
		strength: doublePrecision("strength").notNull().default(0.5),
		context: text("context"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_edge").on(t.sourceFactId, t.targetFactId, t.relationType),
		index("idx_memory_edges_target").on(t.targetFactId),
		index("idx_memory_edges_type").on(t.relationType),
		foreignKey({
			name: "memory_edges_source_fact_id_memory_facts_id_fk",
			columns: [t.sourceFactId],
			foreignColumns: [memoryFacts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_edges_target_fact_id_memory_facts_id_fk",
			columns: [t.targetFactId],
			foreignColumns: [memoryFacts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("memory_edges_projection_recent").on(
			t.createdAt.desc().nullsFirst(),
			t.id.desc().nullsFirst(),
		),
	],
);
export const memoryFactCitations = pgTable(
	"memory_fact_citations",
	{
		organizationId: text("organization_id").notNull(),
		citedFactId: text("cited_fact_id").notNull(),
		consolidatedFactId: text("consolidated_fact_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({ columns: [t.consolidatedFactId, t.citedFactId] }),
		index("idx_memory_fact_citations_org_cited").on(
			t.organizationId,
			t.citedFactId,
		),
		foreignKey({
			name: "memory_fact_citations_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_fact_citations_consolidated_fact_id_memory_facts_id_fk",
			columns: [t.consolidatedFactId],
			foreignColumns: [memoryFacts.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
/** The meaning of a memory's text, for finding it in other words or languages. */
export const memoryFactVectors = pgTable(
	"memory_fact_vectors",
	{
		factId: text("fact_id").primaryKey(),
		model: text("model").notNull(),
		contentHash: text("content_hash").notNull(),
		vector: text("vector").notNull(),
	},
	(t) => [
		foreignKey({
			name: "memory_fact_vectors_fact_id_memory_facts_id_fk",
			columns: [t.factId],
			foreignColumns: [memoryFacts.id],
		}).onDelete("cascade"),
	],
);
export const memoryFactOrgCounts = pgTable(
	"memory_fact_org_counts",
	{
		organizationId: text("organization_id").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		foreignKey({
			name: "memory_fact_org_counts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const memoryFacts = pgTable(
	"memory_facts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		tediId: text("tedi_id"),
		domainId: text("domain_id"),
		content: text("content").notNull(),
		summary: text("summary"),
		factType: text("fact_type", { enum: MEMORY_FACT_TYPES }).notNull(),
		confidence: doublePrecision("confidence").notNull().default(0.8),
		validFrom: text("valid_from").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		validTo: text("valid_to"),
		status: text("status", { enum: ["probation", "active"] }).default("active"),
		source: text("source"),
		sourceSessionId: text("source_session_id"),
		sourceUrl: text("source_url"),
		sourceHash: text("source_hash"),
		embeddingId: text("embedding_id"),
		topicKey: text("topic_key"),
		memoryScope: text("memory_scope", { enum: MEMORY_SCOPES }).default("tedi"),
		usePolicy: text("use_policy", { enum: MEMORY_USE_POLICIES }).default(
			"can_use_as_evidence",
		),
		reviewStatus: text("review_status", {
			enum: MEMORY_REVIEW_STATUSES,
		}).default("pending"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		priority: text("priority", { enum: FACT_PRIORITIES }).default("active"),
		visibility: text("visibility", { enum: FACT_VISIBILITIES }).default(
			"private",
		),
		promotedFrom: text("promoted_from"),
		promotedAt: text("promoted_at"),
		lastVerifiedAt: text("last_verified_at"),
		lastAccessedAt: text("last_accessed_at"),
		accessCount: bigint("access_count", { mode: "number" })
			.notNull()
			.default(0),
		usageCount: bigint("usage_count", { mode: "number" }).notNull().default(0),
		archivedAt: text("archived_at"),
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
		index("idx_memory_facts_priority_rank").on(
			t.organizationId,
			t.priority,
			t.archivedAt,
			t.confidence,
			t.lastAccessedAt,
		),
		index("idx_memory_facts_domain").on(t.domainId),
		index("idx_memory_facts_type").on(t.factType),
		index("idx_memory_facts_source").on(t.source),
		index("idx_memory_facts_org_source_id").on(
			t.organizationId,
			t.source,
			t.id,
		),
		index("idx_memory_facts_org_type_live_rank").on(
			t.organizationId,
			t.factType,
			t.archivedAt,
			t.validTo,
			t.confidence,
			t.lastAccessedAt,
			t.createdAt,
		),
		index("idx_memory_facts_org_live_rank").on(
			t.organizationId,
			t.archivedAt,
			t.validTo,
			t.confidence,
			t.lastAccessedAt,
			t.createdAt,
		),
		index("idx_memory_facts_org_recall_time")
			.on(
				t.organizationId,
				sql`(coalesce(${t.validFrom}, ${t.createdAt}) COLLATE "C")`,
			)
			.where(sql`${t.archivedAt} IS NULL`),
		index("idx_memory_facts_org_recall_until")
			.on(t.organizationId, sql`(${t.validTo} COLLATE "C")`)
			.where(sql`${t.archivedAt} IS NULL AND ${t.validTo} IS NOT NULL`),
		// Date search seeks one audience at a time (recallAudience() and
		// liveColumns() in queries/memory-graph/recall-query.ts).
		index("idx_memory_facts_org_audience_time")
			.on(
				t.organizationId,
				sql`(CASE WHEN ${t.visibility} IN ('org','shared') THEN '' WHEN ${t.visibility} = 'private' THEN ${t.tediId} END)`,
				sql`(coalesce(${t.validFrom}, ${t.createdAt}) COLLATE "C")`,
			)
			.where(
				sql`${t.archivedAt} IS NULL AND coalesce(${t.reviewStatus}, '') NOT IN ('restricted','rejected','superseded','stale','disputed')`,
			),
		index("idx_memory_facts_org_audience_until")
			.on(
				t.organizationId,
				sql`(CASE WHEN ${t.visibility} IN ('org','shared') THEN '' WHEN ${t.visibility} = 'private' THEN ${t.tediId} END)`,
				sql`(${t.validTo} COLLATE "C")`,
			)
			.where(
				sql`${t.archivedAt} IS NULL AND ${t.validTo} IS NOT NULL AND coalesce(${t.reviewStatus}, '') NOT IN ('restricted','rejected','superseded','stale','disputed')`,
			),
		index("idx_memory_facts_status").on(t.status),
		index("idx_memory_facts_org_domain_live").on(
			t.organizationId,
			t.domainId,
			t.archivedAt,
			t.validTo,
			t.createdAt,
		),
		index("idx_memory_facts_topic_key").on(t.organizationId, t.topicKey),
		index("idx_memory_facts_org_source_hash")
			.on(t.organizationId, t.sourceHash)
			.where(sql`${t.sourceHash} IS NOT NULL`),
		index("idx_memory_facts_flywheel_created").on(
			t.organizationId,
			t.tediId,
			t.createdAt,
		),
		index("idx_memory_facts_flywheel_accessed").on(
			t.organizationId,
			t.lastAccessedAt,
		),
		index("idx_memory_facts_flywheel_updated").on(
			t.organizationId,
			t.updatedAt,
		),
		index("idx_memory_facts_visibility_policy_updated").on(
			t.organizationId,
			t.visibility,
			t.reviewStatus,
			t.usePolicy,
			t.updatedAt,
		),
		index("memory_facts_tedi_domain_idx").on(t.tediId, t.domainId),
		index("idx_memory_facts_org_domain_live_created")
			.on(t.organizationId, t.domainId, t.createdAt)
			.where(sql`${t.archivedAt} IS NULL AND ${t.validTo} IS NULL`),
		// Holds every column the Brain lifecycle charts read, so they need no rows
		// (getFactLifecycle() in queries/flywheel/fact-lifecycle.ts).
		index("idx_memory_facts_org_lifecycle")
			.on(t.organizationId, t.confidence, t.status, t.accessCount, t.tediId)
			.where(sql`${t.archivedAt} IS NULL AND ${t.validTo} IS NULL`),
		index("idx_memory_facts_org_live_topic_prefix")
			.on(t.organizationId, sql`${t.topicKey} COLLATE "C"`)
			.where(
				sql`${t.topicKey} IS NOT NULL AND ${t.archivedAt} IS NULL AND ${t.validTo} IS NULL`,
			),
		foreignKey({
			name: "memory_facts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_facts_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_facts_domain_id_memory_domains_id_fk",
			columns: [t.domainId],
			foreignColumns: [memoryDomains.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		index("idx_memory_facts_recall_content_gin").using(
			"gin",
			sql`to_tsvector('simple', coalesce(${t.summary}, '') || E'\\n' || ${t.content})`,
		),
	],
);
export const rationaleOrgCounts = pgTable(
	"rationale_org_counts",
	{
		orgId: text("org_id").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull().default(0),
	},
	(t) => [
		foreignKey({
			name: "rationale_org_counts_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const tediExpertise = pgTable(
	"tedi_expertise",
	{
		id: text("id").primaryKey(),
		tediId: text("tedi_id").notNull(),
		domainId: text("domain_id").notNull(),
		factCount: bigint("fact_count", { mode: "number" }).notNull().default(0),
		avgConfidence: doublePrecision("avg_confidence").notNull().default(0),
		expertiseLevel: text("expertise_level")
			.$type<ExpertiseLevel>()
			.notNull()
			.default("novice"),
		lastActivityAt: text("last_activity_at"),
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
		uniqueIndex("uniq_tedi_domain").on(t.tediId, t.domainId),
		index("idx_tedi_expertise_domain").on(t.domainId),
		foreignKey({
			name: "tedi_expertise_tedi_id_tedis_id_fk",
			columns: [t.tediId],
			foreignColumns: [tedis.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "tedi_expertise_domain_id_memory_domains_id_fk",
			columns: [t.domainId],
			foreignColumns: [memoryDomains.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const memoryPolicyRevisions = pgTable(
	"memory_policy_revisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		scopeKind: text("scope_kind", {
			enum: ["organization", "workspace", "tedi"],
		}).notNull(),
		scopeId: text("scope_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		overrides: jsonb("overrides").$type<MemoryPolicyOverrides>().notNull(),
		changeSummary: text("change_summary"),
		rollbackOfRevisionId: text("rollback_of_revision_id"),
		createdBy: text("created_by").notNull(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("memory_policy_revisions_scope_revision_unique").on(
			t.organizationId,
			t.scopeKind,
			t.scopeId,
			t.revision,
		),
		index("memory_policy_revisions_org_idx").on(t.organizationId),
		foreignKey({
			name: "memory_policy_revisions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const graphRetrievalBenchmarkCases = pgTable(
	"graph_retrieval_benchmark_cases",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		suiteId: text("suite_id").notNull(),
		suiteRevision: bigint("suite_revision", { mode: "number" }).notNull(),
		caseKey: text("case_key").notNull(),
		query: text("query").notNull(),
		anchorFactIds: jsonb("anchor_fact_ids")
			.$type<string[]>()
			.notNull()
			.default([]),
		expectedFactIds: jsonb("expected_fact_ids").$type<string[]>().notNull(),
		expectedEdges: jsonb("expected_edges")
			.$type<GraphBenchmarkEdge[]>()
			.notNull()
			.default([]),
		expectedPaths: jsonb("expected_paths")
			.$type<GraphBenchmarkPath[]>()
			.notNull()
			.default([]),
		forbiddenFactIds: jsonb("forbidden_fact_ids")
			.$type<string[]>()
			.notNull()
			.default([]),
		validAt: text("valid_at").notNull(),
		answerRubric: jsonb("answer_rubric")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		artifactUri: text("artifact_uri"),
		tags: jsonb("tags").$type<string[]>().notNull().default([]),
		difficulty: text("difficulty", {
			enum: ["basic", "intermediate", "advanced", "adversarial"],
		})
			.notNull()
			.default("intermediate"),
		checksum: text("checksum").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_graph_benchmark_case_key").on(t.suiteId, t.caseKey),
		uniqueIndex("uniq_graph_benchmark_case_checksum").on(t.suiteId, t.checksum),
		index("idx_graph_benchmark_case_suite").on(
			t.organizationId,
			t.suiteId,
			t.caseKey,
		),
		foreignKey({
			name: "graph_retrieval_benchmark_cases_organization_id_organizations_i",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_benchmark_cases_suite_id_graph_retrieval_benchm",
			columns: [t.suiteId],
			foreignColumns: [graphRetrievalBenchmarkSuites.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_graph_benchmark_case_expected",
			sql`((jsonb_array_length(expected_fact_ids) > 0) OR (jsonb_array_length(expected_edges) > 0) OR (jsonb_array_length(expected_paths) > 0))`,
		),
		check(
			"chk_graph_benchmark_case_shape",
			sql`((length(TRIM(BOTH FROM query)) > 0) AND (length(checksum) > 0) AND (suite_revision >= 0))`,
		),
	],
);
export const graphRetrievalBenchmarkResults = pgTable(
	"graph_retrieval_benchmark_results",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		runId: text("run_id").notNull(),
		caseId: text("case_id").notNull(),
		origin: text("origin", { enum: ["manual", "builtin"] })
			.notNull()
			.default("manual"),
		retrievedFactIds: jsonb("retrieved_fact_ids").$type<string[]>().notNull(),
		returnedEdges: jsonb("returned_edges")
			.$type<GraphBenchmarkEdge[]>()
			.notNull()
			.default([]),
		returnedPaths: jsonb("returned_paths")
			.$type<GraphBenchmarkPath[]>()
			.notNull()
			.default([]),
		answer: text("answer"),
		citedFactIds: jsonb("cited_fact_ids")
			.$type<string[]>()
			.notNull()
			.default([]),
		claimSupport: jsonb("claim_support")
			.$type<GraphBenchmarkClaimSupport[]>()
			.notNull()
			.default([]),
		metrics: jsonb("metrics").$type<GraphBenchmarkCaseMetrics>().notNull(),
		inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
		outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
		latencyMs: bigint("latency_ms", { mode: "number" }).notNull(),
		costUsd: doublePrecision("cost_usd").notNull(),
		passed: boolean("passed").notNull(),
		failureReasons: jsonb("failure_reasons")
			.$type<string[]>()
			.notNull()
			.default([]),
		traceArtifactUri: text("trace_artifact_uri"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_graph_benchmark_result_case").on(t.runId, t.caseId),
		index("idx_graph_benchmark_result_run").on(t.organizationId, t.runId),
		foreignKey({
			name: "graph_retrieval_benchmark_results_organization_id_organizations",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_benchmark_results_run_id_graph_retrieval_benchm",
			columns: [t.runId],
			foreignColumns: [graphRetrievalBenchmarkRuns.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_benchmark_results_case_id_graph_retrieval_bench",
			columns: [t.caseId],
			foreignColumns: [graphRetrievalBenchmarkCases.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_graph_benchmark_result_cost",
			sql`((input_tokens >= 0) AND (output_tokens >= 0) AND (latency_ms >= 0) AND (cost_usd >= (0)::double precision))`,
		),
	],
);
export const graphRetrievalBenchmarkRuns = pgTable(
	"graph_retrieval_benchmark_runs",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		suiteId: text("suite_id").notNull(),
		suiteChecksum: text("suite_checksum").notNull(),
		pairedRunKey: text("paired_run_key").notNull(),
		variant: text("variant", { enum: ["baseline", "graph"] }).notNull(),
		retrievalPolicyVersion: text("retrieval_policy_version").notNull(),
		harnessVersionId: text("harness_version_id"),
		modelProvider: text("model_provider").notNull(),
		modelId: text("model_id").notNull(),
		modelVersion: text("model_version").notNull(),
		projectionSnapshot: jsonb("projection_snapshot")
			.$type<GraphBenchmarkProjectionSnapshot>()
			.notNull(),
		seed: bigint("seed", { mode: "number" }).notNull(),
		status: text("status", { enum: ["running", "completed", "failed"] })
			.notNull()
			.default("running"),
		caseCount: bigint("case_count", { mode: "number" }).notNull().default(0),
		aggregateMetrics:
			jsonb("aggregate_metrics").$type<GraphBenchmarkAggregateMetrics>(),
		totalInputTokens: bigint("total_input_tokens", { mode: "number" })
			.notNull()
			.default(0),
		totalOutputTokens: bigint("total_output_tokens", { mode: "number" })
			.notNull()
			.default(0),
		totalLatencyMs: bigint("total_latency_ms", { mode: "number" })
			.notNull()
			.default(0),
		totalCostUsd: doublePrecision("total_cost_usd").notNull().default(0),
		eligible: boolean("eligible").notNull().default(false),
		traceArtifactUri: text("trace_artifact_uri"),
		failureReason: text("failure_reason"),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at"),
	},
	(t) => [
		uniqueIndex("uniq_graph_benchmark_run_pair_variant").on(
			t.organizationId,
			t.pairedRunKey,
			t.variant,
		),
		uniqueIndex("uniq_graph_benchmark_run_org_id").on(t.organizationId, t.id),
		index("idx_graph_benchmark_run_suite").on(
			t.organizationId,
			t.suiteId,
			t.status,
			t.startedAt,
		),
		foreignKey({
			name: "graph_retrieval_benchmark_runs_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_benchmark_runs_suite_id_graph_retrieval_benchma",
			columns: [t.suiteId],
			foreignColumns: [graphRetrievalBenchmarkSuites.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_graph_benchmark_run_lifecycle",
			sql`(((status = 'running'::text) AND (completed_at IS NULL) AND (aggregate_metrics IS NULL)) OR ((status = 'completed'::text) AND (completed_at IS NOT NULL) AND (aggregate_metrics IS NOT NULL) AND (failure_reason IS NULL)) OR ((status = 'failed'::text) AND (completed_at IS NOT NULL) AND (failure_reason IS NOT NULL)))`,
		),
		check(
			"chk_graph_benchmark_run_totals",
			sql`((case_count >= 0) AND (total_input_tokens >= 0) AND (total_output_tokens >= 0) AND (total_latency_ms >= 0) AND (total_cost_usd >= (0)::double precision))`,
		),
	],
);
export const graphRetrievalBenchmarkSuites = pgTable(
	"graph_retrieval_benchmark_suites",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status", { enum: ["draft", "locked", "retired"] })
			.notNull()
			.default("draft"),
		split: text("split", {
			enum: ["validation", "locked_test", "canary"],
		}).notNull(),
		revision: bigint("revision", { mode: "number" }).notNull().default(0),
		caseCount: bigint("case_count", { mode: "number" }).notNull().default(0),
		definitionChecksum: text("definition_checksum"),
		sourceCommit: text("source_commit"),
		artifactUri: text("artifact_uri"),
		createdByType: text("created_by_type", {
			enum: ["user", "tedi", "service", "api_key", "external_agent", "system"],
		}).notNull(),
		createdById: text("created_by_id").notNull(),
		lockedAt: text("locked_at"),
		retiredAt: text("retired_at"),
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
		uniqueIndex("uniq_graph_benchmark_suite_version").on(
			t.organizationId,
			t.name,
			t.version,
		),
		uniqueIndex("uniq_graph_benchmark_suite_org_id").on(t.organizationId, t.id),
		index("idx_graph_benchmark_suite_status").on(
			t.organizationId,
			t.status,
			t.split,
		),
		foreignKey({
			name: "graph_retrieval_benchmark_suites_organization_id_organizations_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_graph_benchmark_suite_lifecycle",
			sql`(((status = 'draft'::text) AND (locked_at IS NULL) AND (retired_at IS NULL) AND (definition_checksum IS NULL)) OR ((status = 'locked'::text) AND (locked_at IS NOT NULL) AND (retired_at IS NULL) AND (length(definition_checksum) > 0)) OR ((status = 'retired'::text) AND (locked_at IS NOT NULL) AND (retired_at IS NOT NULL) AND (length(definition_checksum) > 0)))`,
		),
		check(
			"chk_graph_benchmark_suite_version",
			sql`((version > 0) AND (revision >= 0) AND (case_count >= 0))`,
		),
	],
);
export const graphRetrievalEvidenceArchives = pgTable(
	"graph_retrieval_evidence_archives",
	{
		organizationId: text("organization_id").notNull(),
		policy: text("policy", { enum: ["benchmark", "graduation"] }).notNull(),
		sourceId: text("source_id").notNull(),
		sha256: text("sha256").notNull(),
		bytes: bigint("bytes", { mode: "number" }).notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.policy, t.sourceId] }),
		foreignKey({
			name: "graph_retrieval_evidence_archives_organization_id_organizations",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"chk_graph_retrieval_evidence_archive",
			sql`${t.policy} IN ('benchmark', 'graduation') AND length(${t.sha256}) = 64 AND ${t.bytes} > 0`,
		),
	],
);
export const graphRetrievalGraduationEvaluations = pgTable(
	"graph_retrieval_graduation_evaluations",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		suiteId: text("suite_id").notNull(),
		baselineRunId: text("baseline_run_id").notNull(),
		graphRunId: text("graph_run_id").notNull(),
		evaluatorVersion: text("evaluator_version").notNull(),
		passed: boolean("passed").notNull(),
		gates: jsonb("gates").$type<GraphBenchmarkGraduationGates>().notNull(),
		pairedMetrics: jsonb("paired_metrics")
			.$type<Record<string, number>>()
			.notNull(),
		projectionSnapshot: jsonb("projection_snapshot")
			.$type<GraphBenchmarkProjectionSnapshot>()
			.notNull(),
		reasons: jsonb("reasons").$type<string[]>().notNull(),
		evaluatedAt: text("evaluated_at").notNull(),
	},
	(t) => [
		uniqueIndex("uniq_graph_benchmark_graduation_pair").on(
			t.baselineRunId,
			t.graphRunId,
			t.evaluatorVersion,
		),
		index("idx_graph_benchmark_graduation_suite").on(
			t.organizationId,
			t.suiteId,
			t.evaluatedAt,
		),
		foreignKey({
			name: "graph_retrieval_graduation_evaluations_organization_id_organiza",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_graduation_evaluations_suite_id_graph_retrieval",
			columns: [t.suiteId],
			foreignColumns: [graphRetrievalBenchmarkSuites.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_graduation_evaluations_baseline_run_id_graph_re",
			columns: [t.baselineRunId],
			foreignColumns: [graphRetrievalBenchmarkRuns.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "graph_retrieval_graduation_evaluations_graph_run_id_graph_retri",
			columns: [t.graphRunId],
			foreignColumns: [graphRetrievalBenchmarkRuns.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_graph_benchmark_graduation_distinct_runs",
			sql`(baseline_run_id <> graph_run_id)`,
		),
	],
);
export const memoryEntities = pgTable(
	"memory_entities",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		entityType: text("entity_type").$type<MemoryEntityType>().notNull(),
		displayName: text("display_name").notNull(),
		normalizedName: text("normalized_name").notNull(),
		status: text("status", { enum: ["active", "merged", "deprecated"] })
			.notNull()
			.default("active"),
		mergedIntoEntityId: text("merged_into_entity_id"),
		version: bigint("version", { mode: "number" }).notNull().default(0),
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
		uniqueIndex("uniq_memory_entity_org_id").on(t.organizationId, t.id),
		index("idx_memory_entity_candidate").on(
			t.organizationId,
			t.entityType,
			t.normalizedName,
			t.status,
		),
		index("idx_memory_entity_merge_target").on(
			t.organizationId,
			t.mergedIntoEntityId,
		),
		foreignKey({
			name: "memory_entities_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entities_merged_into_entity_id_memory_entities_id_fk",
			columns: [t.mergedIntoEntityId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		// Covers lexical recall's entity pool, which reads up to 512 names in id
		// order: one heap page per name otherwise, as ids are random.
		index("idx_memory_entities_recall_pool").on(
			t.organizationId,
			t.id,
			t.status,
			t.displayName,
		),
		index("idx_memory_entities_recall_name_gin").using(
			"gin",
			sql`to_tsvector('simple'::regconfig, display_name)`,
		),
		check(
			"chk_memory_entity_merge_state",
			sql`(((status = 'merged'::text) AND (merged_into_entity_id IS NOT NULL) AND (merged_into_entity_id <> id)) OR ((status <> 'merged'::text) AND (merged_into_entity_id IS NULL)))`,
		),
		check(
			"chk_memory_entity_name",
			sql`((length(TRIM(BOTH FROM display_name)) > 0) AND (length(normalized_name) > 0))`,
		),
		check("chk_memory_entity_version", sql`(version >= 0)`),
	],
);
export const memoryEntityAliases = pgTable(
	"memory_entity_aliases",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		entityId: text("entity_id").notNull(),
		surfaceForm: text("surface_form").notNull(),
		normalizedForm: text("normalized_form").notNull(),
		aliasKind: text("alias_kind").notNull(),
		locale: text("locale").notNull().default("und"),
		confidence: doublePrecision("confidence").notNull(),
		reviewStatus: text("review_status").notNull().default("pending"),
		sourceMentionId: text("source_mention_id"),
		validFrom: text("valid_from")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		validTo: text("valid_to"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_alias").on(
			t.organizationId,
			t.entityId,
			t.normalizedForm,
			t.locale,
		),
		index("idx_memory_entity_alias_lookup").on(
			t.organizationId,
			t.normalizedForm,
			t.reviewStatus,
		),
		foreignKey({
			name: "memory_entity_aliases_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_aliases_entity_id_memory_entities_id_fk",
			columns: [t.entityId],
			foreignColumns: [memoryEntities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_aliases_source_mention_id_memory_entity_mentions_",
			columns: [t.sourceMentionId],
			foreignColumns: [memoryEntityMentions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_memory_entity_alias_confidence",
			sql`((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))`,
		),
		check(
			"chk_memory_entity_alias_validity",
			sql`((valid_to IS NULL) OR ((valid_to)::timestamp with time zone > (valid_from)::timestamp with time zone))`,
		),
	],
);
export const memoryEntityMentions = pgTable(
	"memory_entity_mentions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		occurrenceKey: text("occurrence_key").notNull(),
		sourceFactId: text("source_fact_id"),
		sourceUri: text("source_uri"),
		sourceContentHash: text("source_content_hash"),
		sourceSessionId: text("source_session_id"),
		sourceRunId: text("source_run_id"),
		surfaceForm: text("surface_form").notNull(),
		normalizedForm: text("normalized_form").notNull(),
		proposedType: text("proposed_type").$type<MemoryEntityType>().notNull(),
		charStart: bigint("char_start", { mode: "number" }),
		charEnd: bigint("char_end", { mode: "number" }),
		extractor: text("extractor").notNull(),
		extractorVersion: text("extractor_version").notNull(),
		modelId: text("model_id"),
		harnessVersionId: text("harness_version_id"),
		confidence: doublePrecision("confidence").notNull(),
		evidence: jsonb("evidence")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_mention_occurrence").on(
			t.organizationId,
			t.occurrenceKey,
		),
		index("idx_memory_entity_mention_source_fact").on(
			t.organizationId,
			t.sourceFactId,
		),
		index("idx_memory_entity_mention_candidate").on(
			t.organizationId,
			t.proposedType,
			t.normalizedForm,
			t.createdAt,
		),
		foreignKey({
			name: "memory_entity_mentions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_mentions_source_fact_id_memory_facts_id_fk",
			columns: [t.sourceFactId],
			foreignColumns: [memoryFacts.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_memory_entity_mention_confidence",
			sql`((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))`,
		),
		check(
			"chk_memory_entity_mention_span",
			sql`(((char_start IS NULL) AND (char_end IS NULL)) OR ((char_start >= 0) AND (char_end > char_start)))`,
		),
		check(
			"chk_memory_entity_mention_surface",
			sql`((length(TRIM(BOTH FROM surface_form)) > 0) AND (length(normalized_form) > 0))`,
		),
	],
);
export const memoryEntityResolutionDecisions = pgTable(
	"memory_entity_resolution_decisions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		clientProposalKey: text("client_proposal_key").notNull(),
		operation: text("operation")
			.$type<MemoryEntityResolutionOperation>()
			.notNull(),
		mentionId: text("mention_id"),
		aliasId: text("alias_id"),
		sourceEntityId: text("source_entity_id"),
		targetEntityId: text("target_entity_id"),
		status: text("status", { enum: ["proposed", "accepted", "rejected"] })
			.notNull()
			.default("proposed"),
		confidence: doublePrecision("confidence").notNull(),
		rationale: text("rationale").notNull(),
		evidence: jsonb("evidence")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		proposedByType: text("proposed_by_type")
			.$type<MemoryEntityActorType>()
			.notNull(),
		proposedById: text("proposed_by_id").notNull(),
		reviewedByType: text("reviewed_by_type").$type<MemoryEntityActorType>(),
		reviewedById: text("reviewed_by_id"),
		reviewRationale: text("review_rationale"),
		sourceRunId: text("source_run_id"),
		expectedMentionVersion: bigint("expected_mention_version", {
			mode: "number",
		}).notNull(),
		expectedHeadDecisionId: text("expected_head_decision_id"),
		expectedEntityVersion: bigint("expected_entity_version", {
			mode: "number",
		}),
		version: bigint("version", { mode: "number" }).notNull().default(0),
		supersedesDecisionId: text("supersedes_decision_id"),
		rollbackOfDecisionId: text("rollback_of_decision_id"),
		inverse: jsonb("inverse").$type<MemoryEntityResolutionInverse>().notNull(),
		proposedAt: text("proposed_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		reviewedAt: text("reviewed_at"),
		appliedAt: text("applied_at"),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_resolution_proposal").on(
			t.organizationId,
			t.clientProposalKey,
		),
		uniqueIndex("uniq_memory_entity_resolution_rollback").on(
			t.rollbackOfDecisionId,
		),
		index("idx_memory_entity_resolution_mention").on(
			t.organizationId,
			t.mentionId,
			t.proposedAt,
		),
		index("idx_memory_entity_resolution_status").on(
			t.organizationId,
			t.status,
			t.proposedAt,
		),
		foreignKey({
			name: "memory_entity_resolution_decisions_organization_id_organization",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_mention_id_memory_entity_men",
			columns: [t.mentionId],
			foreignColumns: [memoryEntityMentions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_alias_id_memory_entity_alias",
			columns: [t.aliasId],
			foreignColumns: [memoryEntityAliases.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_source_entity_id_memory_enti",
			columns: [t.sourceEntityId],
			foreignColumns: [memoryEntities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_target_entity_id_memory_enti",
			columns: [t.targetEntityId],
			foreignColumns: [memoryEntities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_supersedes_decision_id_memor",
			columns: [t.supersedesDecisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_decisions_rollback_of_decision_id_memo",
			columns: [t.rollbackOfDecisionId],
			foreignColumns: [t.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_memory_entity_resolution_confidence",
			sql`((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))`,
		),
		check(
			"chk_memory_entity_resolution_independence",
			sql`((reviewed_by_id IS NULL) OR (reviewed_by_type <> proposed_by_type) OR (reviewed_by_id <> proposed_by_id))`,
		),
		check(
			"chk_memory_entity_resolution_operation_shape",
			sql`(((operation = ANY (ARRAY['link_mention'::text, 'reassign_mention'::text])) AND (mention_id IS NOT NULL) AND (target_entity_id IS NOT NULL) AND (rollback_of_decision_id IS NULL)) OR ((operation = 'rollback'::text) AND (mention_id IS NOT NULL) AND (rollback_of_decision_id IS NOT NULL)) OR ((operation = 'link_alias'::text) AND (alias_id IS NOT NULL) AND (target_entity_id IS NOT NULL)) OR ((operation = ANY (ARRAY['merge_entities'::text, 'split_entity'::text])) AND (source_entity_id IS NOT NULL)))`,
		),
		check(
			"chk_memory_entity_resolution_review_pair",
			sql`(((reviewed_by_type IS NULL) AND (reviewed_by_id IS NULL)) OR ((reviewed_by_type IS NOT NULL) AND (reviewed_by_id IS NOT NULL)))`,
		),
		check(
			"chk_memory_entity_resolution_review_state",
			sql`(((status = 'proposed'::text) AND (reviewed_by_id IS NULL) AND (reviewed_at IS NULL) AND (applied_at IS NULL)) OR ((status = 'rejected'::text) AND (reviewed_by_id IS NOT NULL) AND (reviewed_at IS NOT NULL) AND (applied_at IS NULL)) OR ((status = 'accepted'::text) AND (reviewed_by_id IS NOT NULL) AND (reviewed_at IS NOT NULL) AND (applied_at IS NOT NULL)))`,
		),
		check(
			"chk_memory_entity_resolution_versions",
			sql`((expected_mention_version >= 0) AND (version >= 0) AND ((expected_entity_version IS NULL) OR (expected_entity_version >= 0)))`,
		),
	],
);
export const memoryEntityResolutionHeads = pgTable(
	"memory_entity_resolution_heads",
	{
		mentionId: text("mention_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		version: bigint("version", { mode: "number" }).notNull().default(0),
		currentResolutionId: text("current_resolution_id"),
		currentEntityId: text("current_entity_id"),
		lastDecisionId: text("last_decision_id"),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_head_org_mention").on(
			t.organizationId,
			t.mentionId,
		),
		index("idx_memory_entity_head_current").on(
			t.organizationId,
			t.currentEntityId,
		),
		foreignKey({
			name: "memory_entity_resolution_heads_mention_id_memory_entity_mention",
			columns: [t.mentionId],
			foreignColumns: [memoryEntityMentions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_heads_organization_id_organizations_id",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolution_heads_current_entity_id_memory_entitie",
			columns: [t.currentEntityId],
			foreignColumns: [memoryEntities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		check(
			"chk_memory_entity_head_shape",
			sql`(((current_resolution_id IS NULL) AND (current_entity_id IS NULL) AND (last_decision_id IS NULL)) OR ((current_resolution_id IS NOT NULL) AND (last_decision_id IS NOT NULL)))`,
		),
		check("chk_memory_entity_head_version", sql`(version >= 0)`),
	],
);
export const memoryEntityResolutions = pgTable(
	"memory_entity_resolutions",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		mentionId: text("mention_id").notNull(),
		entityId: text("entity_id"),
		decisionId: text("decision_id").notNull(),
		resolutionKind: text("resolution_kind", {
			enum: ["linked", "unresolved"],
		}).notNull(),
		status: text("status", { enum: ["active", "revoked"] })
			.notNull()
			.default("active"),
		confidence: doublePrecision("confidence").notNull(),
		validFrom: text("valid_from").notNull(),
		validTo: text("valid_to"),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		uniqueIndex("uniq_memory_entity_resolution_decision").on(t.decisionId),
		index("idx_memory_entity_resolution_entity").on(
			t.organizationId,
			t.entityId,
			t.status,
		),
		index("idx_memory_entity_resolution_temporal").on(
			t.organizationId,
			t.mentionId,
			t.validFrom,
			t.validTo,
		),
		index("idx_memory_entity_resolution_active_entity")
			.on(t.organizationId, t.entityId, t.mentionId)
			.where(sql`${t.status} = 'active' AND ${t.validTo} IS NULL`),
		foreignKey({
			name: "memory_entity_resolutions_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolutions_mention_id_memory_entity_mentions_id_",
			columns: [t.mentionId],
			foreignColumns: [memoryEntityMentions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolutions_entity_id_memory_entities_id_fk",
			columns: [t.entityId],
			foreignColumns: [memoryEntities.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		foreignKey({
			name: "memory_entity_resolutions_decision_id_memory_entity_resolution_",
			columns: [t.decisionId],
			foreignColumns: [memoryEntityResolutionDecisions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
		uniqueIndex("uniq_memory_entity_resolution_active")
			.on(t.organizationId, t.mentionId)
			.where(sql`(status = 'active'::text)`),
		check(
			"chk_memory_entity_resolution_confidence",
			sql`((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))`,
		),
		check(
			"chk_memory_entity_resolution_shape",
			sql`(((resolution_kind = 'linked'::text) AND (entity_id IS NOT NULL)) OR ((resolution_kind = 'unresolved'::text) AND (entity_id IS NULL)))`,
		),
		check(
			"chk_memory_entity_resolution_validity",
			sql`(((status = 'active'::text) AND (valid_to IS NULL)) OR ((status = 'revoked'::text) AND (valid_to IS NOT NULL) AND ((valid_to)::timestamp with time zone >= (valid_from)::timestamp with time zone)))`,
		),
	],
);
