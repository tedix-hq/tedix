/** Questions and approvals asked of people about Work. */
import type { CommitmentWakeSource } from "../../schema/commitment-wake-outbox";
import type {
	workInteractionAttention as d1WorkInteractionAttention,
	workInteractionCardPresentations as d1WorkInteractionCardPresentations,
	workInteractionCardRevisions as d1WorkInteractionCardRevisions,
	workInteractionDeliveries as d1WorkInteractionDeliveries,
	workInteractionReplyDrafts as d1WorkInteractionReplyDrafts,
	workInteractionResponses as d1WorkInteractionResponses,
	workInteractions as d1WorkInteractions,
} from "../../schema/work-interactions";
import { organizations } from "./access";
import { projects, workCases, workItems } from "./work";
import { keptJson, keptText } from "../work-text";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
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

export const commitmentWakeOutbox = pgTable(
	"commitment_wake_outbox",
	{
		id: text("id").primaryKey(),
		kind: text("kind").$type<"commitment_wake">().notNull(),
		orgId: text("org_id").notNull(),
		sourceKind: text("source_kind").$type<CommitmentWakeSource>().notNull(),
		sourceId: text("source_id").notNull(),
		changeKey: text("change_key"),
		dueAt: text("due_at").notNull(),
		nextSendAt: text("next_send_at").notNull(),
		cursor: jsonb("cursor").$type<{
			changedAt: string;
			key: string;
			tediId: string;
		}>(),
		completedAt: text("completed_at"),
	},
	(t) => [
		foreignKey({
			name: "commitment_wake_outbox_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const readMarks = pgTable(
	"read_marks",
	{
		organizationId: text("organization_id").notNull(),
		kind: text("kind").notNull(),
		rowId: text("row_id").notNull(),
		lastReadOn: text("last_read_on").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.organizationId, t.kind, t.rowId] }),
		foreignKey({
			name: "read_marks_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workInteractionAttention = pgTable(
	"work_interaction_attention",
	{
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		kind: text("kind")
			.$type<
				NonNullable<(typeof d1WorkInteractionAttention.$inferSelect)["kind"]>
			>()
			.notNull(),
		need: text("need"),
		asks: doublePrecision("asks"),
		decidedAt: text("decided_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.interactionId] }),
		foreignKey({
			name: "work_interaction_attention_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_attention_request",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workInteractionCardPresentations = pgTable(
	"work_interaction_card_presentations",
	{
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		personId: text("person_id").notNull(),
		requestVersion: bigint("request_version", { mode: "number" }).notNull(),
		presentation: jsonb("presentation")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionCardPresentations.$inferSelect)["presentation"]
				>
			>()
			.notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.interactionId] }),
		foreignKey({
			name: "work_interaction_card_presentations_org_id_interaction_id_work_",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workInteractionCardRevisions = pgTable(
	"work_interaction_card_revisions",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		requestId: text("request_id").notNull(),
		revision: bigint("revision", { mode: "number" }).notNull(),
		body: keptText("body").notNull(),
		proposal:
			keptJson("proposal").$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["proposal"]
				>
			>(),
		cause: text("cause")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["cause"]
				>
			>()
			.notNull(),
		actorType: text("actor_type").notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		instruction: keptText("instruction"),
		responseId: text("response_id"),
		field:
			text("field").$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["field"]
				>
			>(),
		anchors:
			keptJson("anchors").$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["anchors"]
				>
			>(),
		anchorsResolved:
			keptJson("anchors_resolved").$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["anchorsResolved"]
				>
			>(),
		summary: keptText("summary"),
		keptHunks:
			keptJson("kept_hunks").$type<
				NonNullable<
					(typeof d1WorkInteractionCardRevisions.$inferSelect)["keptHunks"]
				>
			>(),
		learningEventId: text("learning_event_id"),
		parentRevision: bigint("parent_revision", { mode: "number" }),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		uniqueIndex("uq_card_revision").on(t.orgId, t.requestId, t.revision),
		foreignKey({
			name: "work_interaction_card_revisions_org_id_request_id_work_interact",
			columns: [t.orgId, t.requestId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("no action")
			.onUpdate("no action"),
	],
);
export const workInteractionDecisionHistory = pgTable(
	"work_interaction_decision_history",
	{
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		responseId: text("response_id").notNull(),
		targetType: text("target_type").notNull(),
		targetId: text("target_id").notNull(),
		relationKey: text("relation_key").notNull(),
		respondedAt: text("responded_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.orgId, t.interactionId, t.responseId, t.relationKey],
		}),
		index("idx_work_interaction_decision_history_latest").on(
			t.orgId,
			t.targetType,
			t.targetId,
			t.relationKey,
			t.respondedAt,
			t.responseId,
			t.interactionId,
		),
		foreignKey({
			name: "work_interaction_decision_history_response_id_work_interaction_",
			columns: [t.responseId],
			foreignColumns: [workInteractionResponses.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_interaction_decision_history_org_id_interaction_id_work_in",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workInteractionDeliveries = pgTable(
	"work_interaction_deliveries",
	{
		orgId: text("org_id").notNull(),
		responseId: text("response_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		deliveredAt: text("delivered_at"),
		deliveredVia:
			text("delivered_via").$type<
				NonNullable<
					(typeof d1WorkInteractionDeliveries.$inferSelect)["deliveredVia"]
				>
			>(),
		acknowledgedAt: text("acknowledged_at"),
		handoffTo: text("handoff_to"),
		handoffRef: text("handoff_ref"),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.orgId, t.responseId] }),
		index("idx_work_interaction_deliveries_request").on(
			t.orgId,
			t.interactionId,
		),
		foreignKey({
			name: "work_interaction_deliveries_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "work_interaction_deliveries_response_id_work_interaction_respon",
			columns: [t.responseId],
			foreignColumns: [workInteractionResponses.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_delivery_request",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const workInteractionReplyDrafts = pgTable(
	"work_interaction_reply_drafts",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		drafterType: text("drafter_type")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionReplyDrafts.$inferSelect)["drafterType"]
				>
			>()
			.notNull(),
		drafterId: text("drafter_id").notNull(),
		body: text("body").notNull(),
		rationale: text("rationale").notNull(),
		turnType: text("turn_type"),
		delivery: text("delivery")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionReplyDrafts.$inferSelect)["delivery"]
				>
			>()
			.notNull()
			.default("review"),
		gate: jsonb("gate").$type<
			NonNullable<(typeof d1WorkInteractionReplyDrafts.$inferSelect)["gate"]>
		>(),
		createdAt: text("created_at").notNull(),
	},
	(t) => [
		index("idx_work_interaction_reply_drafts_request").on(
			t.orgId,
			t.interactionId,
			t.createdAt,
		),
		check(
			"chk_work_interaction_reply_draft_body",
			sql`length(${t.body}) BETWEEN 1 AND 6000`,
		),
		check(
			"chk_work_interaction_reply_draft_rationale",
			sql`length(${t.rationale}) BETWEEN 1 AND 2000`,
		),
		check(
			"chk_work_interaction_reply_draft_turn_type",
			sql`${t.turnType} IS NULL OR length(${t.turnType}) BETWEEN 1 AND 64`,
		),
		check(
			"chk_work_interaction_reply_draft_delivery",
			sql`${t.delivery} IN ('review','auto')`,
		),
		foreignKey({
			name: "work_interaction_reply_drafts_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_reply_draft_request",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const workInteractionResponses = pgTable(
	"work_interaction_responses",
	{
		sequence: bigint("sequence", {
			mode: "number",
		}).generatedByDefaultAsIdentity(),
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		resolvedRequestVersion: bigint("resolved_request_version", {
			mode: "number",
		}).notNull(),
		resolutionFence: text("resolution_fence").notNull(),
		responderType: text("responder_type")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionResponses.$inferSelect)["responderType"]
				>
			>()
			.notNull(),
		responderId: text("responder_id").notNull(),
		responderSessionId: text("responder_session_id"),
		responderExternalSessionKey: text("responder_external_session_key"),
		body: keptText("body").notNull(),
		responseKind: text("response_kind")
			.$type<
				NonNullable<
					(typeof d1WorkInteractionResponses.$inferSelect)["responseKind"]
				>
			>()
			.notNull(),
		artifactRef: text("artifact_ref"),
		artifactVersion: text("artifact_version"),
		artifactDigest: text("artifact_digest"),
		resolvesRequest: boolean("resolves_request").notNull().default(false),
		metadata: keptJson("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		respondedAt: text("responded_at").notNull(),
	},
	(t) => [
		index("idx_work_interaction_responses_time").on(t.respondedAt),
		index("idx_work_interaction_responses_cursor").on(
			t.orgId,
			t.interactionId,
			t.respondedAt,
			t.id,
		),
		index("idx_work_interaction_responses_sequence").on(t.sequence),
		foreignKey({
			name: "work_interaction_responses_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_response_request",
			columns: [t.orgId, t.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		})
			.onDelete("restrict")
			.onUpdate("no action"),
	],
);
export const workInteractions = pgTable(
	"work_interactions",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		workItemId: text("work_item_id"),
		caseId: text("case_id"),
		projectId: text("project_id"),
		kind: text("kind")
			.$type<NonNullable<(typeof d1WorkInteractions.$inferSelect)["kind"]>>()
			.notNull(),
		status: text("status")
			.$type<NonNullable<(typeof d1WorkInteractions.$inferSelect)["status"]>>()
			.notNull()
			.default("open"),
		subject: keptText("subject").notNull(),
		prompt: keptText("prompt").notNull(),
		creatorType: text("creator_type")
			.$type<
				NonNullable<(typeof d1WorkInteractions.$inferSelect)["creatorType"]>
			>()
			.notNull(),
		creatorId: text("creator_id").notNull(),
		creatorSessionId: text("creator_session_id"),
		creatorExternalSessionKey: text("creator_external_session_key"),
		targetType:
			text("target_type").$type<
				NonNullable<(typeof d1WorkInteractions.$inferSelect)["targetType"]>
			>(),
		targetId: text("target_id"),
		dueAt: text("due_at"),
		expiresAt: text("expires_at"),
		resolutionFence: text("resolution_fence"),
		createdAt: text("created_at").notNull(),
		resolvedAt: text("resolved_at"),
		cancelledAt: text("cancelled_at"),
		expiredAt: text("expired_at"),
		version: bigint("version", { mode: "number" }).notNull().default(1),
		source: text("source"),
		delegatedOwnerId: text("delegated_owner_id"),
		metadata: keptJson("metadata")
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
	},
	(t) => [
		uniqueIndex("uniq_work_interactions_org_id").on(t.orgId, t.id),
		index("idx_work_interactions_source_status_org").on(
			t.source,
			t.status,
			t.orgId,
			t.createdAt,
		),
		index("idx_work_interactions_due").on(t.dueAt),
		index("idx_work_interactions_target_status").on(
			t.orgId,
			t.targetType,
			t.targetId,
			t.status,
			t.createdAt,
		),
		index("idx_work_interactions_work").on(t.orgId, t.workItemId, t.createdAt),
		index("idx_work_interactions_org_status_created").on(
			t.orgId,
			t.status,
			t.createdAt,
			t.id,
		),
		index("idx_work_interactions_digest_verdict_ids")
			.using("gin", sql`(${t.metadata} #> '{proposalVerdictIds}'::text[])`)
			.where(
				sql`(${t.metadata} #> '{proposalVerdictIds}'::text[]) IS NOT NULL`,
			),
		foreignKey({
			name: "work_interactions_org_id_organizations_id_fk",
			columns: [t.orgId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_item",
			columns: [t.orgId, t.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_case",
			columns: [t.orgId, t.caseId],
			foreignColumns: [workCases.orgId, workCases.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "fk_work_interaction_project",
			columns: [t.orgId, t.projectId],
			foreignColumns: [projects.orgId, projects.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
