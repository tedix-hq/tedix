import type {
	CardFeedbackAnchor,
	CardAnchorResolution,
	KeptCardHunk,
	CardRevision,
} from "@tedix/api-contract/schemas/card-revisions";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DecisionCardPresentation } from "@tedix/api-contract/schemas/decision-card-presentation";
import type { WorkProposal } from "@tedix/api-contract/schemas/work-interactions";
import { getColumns, sql } from "drizzle-orm";
import {
	check,
	foreignKey,
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { organizations } from "./organizations";
import { projects } from "./projects";
import { workCases } from "./work-cases";
import { workItems } from "./work-items";

export const WORK_INTERACTION_KIND_VALUES = [
	"question",
	"input",
	"handoff",
	"coordination",
] as const;
export type WorkInteractionKind = (typeof WORK_INTERACTION_KIND_VALUES)[number];

export const WORK_INTERACTION_STATUS_VALUES = [
	"open",
	"resolved",
	"cancelled",
	"expired",
] as const;
export type WorkInteractionStatus =
	(typeof WORK_INTERACTION_STATUS_VALUES)[number];

export const WORK_INTERACTION_TARGET_TYPE_VALUES = [
	"user",
	"tedi",
	"external_agent",
] as const;
export type WorkInteractionTargetType =
	(typeof WORK_INTERACTION_TARGET_TYPE_VALUES)[number];

export const WORK_INTERACTION_RESPONSE_KIND_VALUES = [
	"answer",
	"input_provided",
	"handoff_accepted",
	"handoff_declined",
	"coordination_update",
] as const;
export type WorkInteractionResponseKind =
	(typeof WORK_INTERACTION_RESPONSE_KIND_VALUES)[number];

export const workInteractions = sqliteTable(
	"work_interactions",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		workItemId: text("work_item_id"),
		caseId: text("case_id"),
		projectId: text("project_id"),
		kind: text("kind", { enum: WORK_INTERACTION_KIND_VALUES }).notNull(),
		status: text("status", { enum: WORK_INTERACTION_STATUS_VALUES })
			.notNull()
			.default("open"),
		subject: text("subject").notNull(),
		prompt: text("prompt").notNull(),
		creatorType: text("creator_type", {
			enum: ["user", "tedi", "external_agent", "system"] as const,
		}).notNull(),
		creatorId: text("creator_id").notNull(),
		creatorSessionId: text("creator_session_id"),
		creatorExternalSessionKey: text("creator_external_session_key"),
		targetType: text("target_type", {
			enum: WORK_INTERACTION_TARGET_TYPE_VALUES,
		}),
		targetId: text("target_id"),
		dueAt: text("due_at"),
		expiresAt: text("expires_at"),
		resolutionFence: text("resolution_fence"),
		createdAt: text("created_at").notNull(),
		resolvedAt: text("resolved_at"),
		cancelledAt: text("cancelled_at"),
		expiredAt: text("expired_at"),
		version: integer("version").notNull().default(1),
		source: text("source").generatedAlwaysAs(
			sql`CASE WHEN json_valid("metadata") THEN json_extract("metadata", '$.source') END`,
			{ mode: "virtual" },
		),
		/** Owner a delegate answered this request for (listDecidedForYou). */
		delegatedOwnerId: text("delegated_owner_id").generatedAlwaysAs(
			sql`CASE WHEN json_valid("metadata") THEN json_extract("metadata", '$.delegatedApproval.ownerId') END`,
			{ mode: "virtual" },
		),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
	},
	(table) => [
		uniqueIndex("uniq_work_interactions_org_id").on(table.orgId, table.id),
		foreignKey({
			name: "fk_work_interaction_item",
			columns: [table.orgId, table.workItemId],
			foreignColumns: [workItems.orgId, workItems.id],
		}).onDelete("cascade"),
		foreignKey({
			name: "fk_work_interaction_case",
			columns: [table.orgId, table.caseId],
			foreignColumns: [workCases.orgId, workCases.id],
		}).onDelete("cascade"),
		foreignKey({
			name: "fk_work_interaction_project",
			columns: [table.orgId, table.projectId],
			foreignColumns: [projects.orgId, projects.id],
		}).onDelete("cascade"),
		index("idx_work_interactions_source_status_org").on(
			table.source,
			table.status,
			table.orgId,
			table.createdAt,
		),
		index("idx_work_interactions_due").on(table.dueAt),
		// The owner's decided-for-you list; partial, only delegated requests.
		index("idx_work_interactions_delegated_owner")
			.on(table.orgId, table.delegatedOwnerId)
			.where(sql`delegated_owner_id IS NOT NULL`),
		index("idx_work_interactions_target_status").on(
			table.orgId,
			table.targetType,
			table.targetId,
			table.status,
			table.createdAt,
		),
		index("idx_work_interactions_work").on(
			table.orgId,
			table.workItemId,
			table.createdAt,
		),
		// Open requests of an organization in creation order: the condition
		// sweep stops at its limit instead of reading and sorting every
		// request the organization ever had.
		index("idx_work_interactions_org_status_created").on(
			table.orgId,
			table.status,
			table.createdAt,
			table.id,
		),
		check(
			"chk_work_interaction_context",
			sql`${table.workItemId} IS NOT NULL OR ${table.caseId} IS NOT NULL OR ${table.projectId} IS NOT NULL`,
		),
	],
);

export const workInteractionCardRevisions = sqliteTable(
	"work_interaction_card_revisions",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id").notNull(),
		requestId: text("request_id").notNull(),
		revision: integer("revision").notNull(),
		body: text("body").notNull(),
		proposal: text("proposal", { mode: "json" }).$type<WorkProposal | null>(),
		cause: text("cause", {
			enum: ["initial", "agent_rewrite", "human_edit", "restore"],
		}).notNull(),
		actorType: text("actor_type").notNull(),
		actorId: text("actor_id").notNull(),
		actorSessionId: text("actor_session_id"),
		instruction: text("instruction"),
		responseId: text("response_id"),
		field: text("field").$type<CardRevision["field"]>(),
		anchors: text("anchors", { mode: "json" }).$type<CardFeedbackAnchor[]>(),
		anchorsResolved: text("anchors_resolved", { mode: "json" }).$type<
			CardAnchorResolution[]
		>(),
		summary: text("summary"),
		keptHunks: text("kept_hunks", { mode: "json" }).$type<KeptCardHunk[]>(),
		learningEventId: text("learning_event_id"),
		parentRevision: integer("parent_revision"),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		uniqueIndex("uq_card_revision").on(
			table.orgId,
			table.requestId,
			table.revision,
		),
		foreignKey({
			columns: [table.orgId, table.requestId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		}),
		check("chk_card_revision_positive", sql`${table.revision} > 0`),
	],
);

export const workInteractionCardPresentations = sqliteTable(
	"work_interaction_card_presentations",
	{
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		personId: text("person_id").notNull(),
		requestVersion: integer("request_version").notNull(),
		presentation: text("presentation", { mode: "json" })
			.$type<DecisionCardPresentation>()
			.notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.orgId, table.interactionId] }),
		foreignKey({
			columns: [table.orgId, table.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		}).onDelete("cascade"),
		check(
			"chk_card_presentation_request_version",
			sql`${table.requestVersion} > 0`,
		),
		check(
			"chk_card_presentation_json",
			sql`json_valid(${table.presentation}) AND json_type(${table.presentation}) = 'object'`,
		),
	],
);

export const workInteractionResponses = sqliteTable(
	"work_interaction_responses",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		interactionId: text("interaction_id").notNull(),
		resolvedRequestVersion: integer("resolved_request_version").notNull(),
		resolutionFence: text("resolution_fence").notNull(),
		responderType: text("responder_type", {
			enum: WORK_INTERACTION_TARGET_TYPE_VALUES,
		}).notNull(),
		responderId: text("responder_id").notNull(),
		responderSessionId: text("responder_session_id"),
		responderExternalSessionKey: text("responder_external_session_key"),
		body: text("body").notNull(),
		responseKind: text("response_kind", {
			enum: WORK_INTERACTION_RESPONSE_KIND_VALUES,
		}).notNull(),
		artifactRef: text("artifact_ref"),
		artifactVersion: text("artifact_version"),
		artifactDigest: text("artifact_digest"),
		resolvesRequest: integer("resolves_request", { mode: "boolean" })
			.notNull()
			.default(false),
		metadata: text("metadata", { mode: "json" })
			.$type<Record<string, JsonValue>>()
			.notNull()
			.default({}),
		respondedAt: text("responded_at").notNull(),
	},
	(table) => [
		foreignKey({
			name: "fk_work_interaction_response_request",
			columns: [table.orgId, table.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		}).onDelete("restrict"),
		index("idx_work_interaction_responses_time").on(table.respondedAt),
		index("idx_work_interaction_responses_cursor").on(
			table.orgId,
			table.interactionId,
			table.respondedAt,
			table.id,
		),
	],
);

/** Indexed relation keys for resolved answers, maintained with their source rows. */
export const workInteractionDecisionHistory = sqliteTable(
	"work_interaction_decision_history",
	{
		orgId: text("org_id").notNull(),
		interactionId: text("interaction_id").notNull(),
		responseId: text("response_id")
			.notNull()
			.references(() => workInteractionResponses.id, { onDelete: "cascade" }),
		targetType: text("target_type").notNull(),
		targetId: text("target_id").notNull(),
		relationKey: text("relation_key").notNull(),
		respondedAt: text("responded_at").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.orgId,
				table.interactionId,
				table.responseId,
				table.relationKey,
			],
		}),
		foreignKey({
			columns: [table.orgId, table.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		}).onDelete("cascade"),
		index("idx_work_interaction_decision_history_latest").on(
			table.orgId,
			table.targetType,
			table.targetId,
			table.relationKey,
			table.respondedAt,
			table.responseId,
			table.interactionId,
		),
	],
);

const decisionHistorySources = `coalesce(nullif(i.metadata -> '$.decisionSources', 'null'), i.metadata -> '$.decisionDeck.sources')`;
/** Used by both the migration backfill and the write triggers. */
export const WORK_INTERACTION_DECISION_HISTORY_SELECT = `
SELECT i.org_id, i.id, a.id, i.target_type, i.target_id,
 json_array('work', i.work_item_id), a.responded_at
FROM work_interactions i JOIN work_interaction_responses a
 ON a.org_id=i.org_id AND a.interaction_id=i.id AND a.resolves_request=1
WHERE i.status='resolved' AND i.target_type IS NOT NULL AND i.target_id IS NOT NULL
 AND i.work_item_id IS NOT NULL
UNION
SELECT i.org_id, i.id, a.id, i.target_type, i.target_id,
 json_array('source', json_extract(${decisionHistorySources}, s.fullkey || '.kind'),
 json_extract(${decisionHistorySources}, s.fullkey || '.id'), json_extract(${decisionHistorySources}, s.fullkey || '.tediId')), a.responded_at
FROM work_interactions i JOIN work_interaction_responses a
 ON a.org_id=i.org_id AND a.interaction_id=i.id AND a.resolves_request=1
CROSS JOIN json_each(${decisionHistorySources}) s
WHERE i.status='resolved' AND i.target_type IS NOT NULL AND i.target_id IS NOT NULL
 AND json_type(${decisionHistorySources})='array'
 AND json_extract(${decisionHistorySources}, s.fullkey || '.kind') IS NOT NULL
 AND json_extract(${decisionHistorySources}, s.fullkey || '.id') IS NOT NULL`;

const refreshDecisionHistory = (org: string, interaction: string) => `
DELETE FROM work_interaction_decision_history WHERE org_id=${org} AND interaction_id=${interaction};
INSERT INTO work_interaction_decision_history
SELECT * FROM (${WORK_INTERACTION_DECISION_HISTORY_SELECT.replaceAll("WHERE i.status=", `WHERE i.org_id=${org} AND i.id=${interaction} AND i.status=`)});`;

export const WORK_INTERACTION_DECISION_HISTORY_TRIGGERS = [
	`CREATE TRIGGER work_interaction_decision_history_request_update
AFTER UPDATE OF org_id, id, work_item_id, target_type, target_id, status, metadata ON work_interactions
BEGIN
DELETE FROM work_interaction_decision_history WHERE org_id=OLD.org_id AND interaction_id=OLD.id;
${refreshDecisionHistory("NEW.org_id", "NEW.id")}
END;`,
	`CREATE TRIGGER work_interaction_decision_history_response_insert
AFTER INSERT ON work_interaction_responses BEGIN
${refreshDecisionHistory("NEW.org_id", "NEW.interaction_id")}
END;`,
	`CREATE TRIGGER work_interaction_decision_history_response_update
AFTER UPDATE OF org_id, id, interaction_id, resolves_request, responded_at ON work_interaction_responses BEGIN
DELETE FROM work_interaction_decision_history WHERE response_id=OLD.id;
${refreshDecisionHistory("NEW.org_id", "NEW.interaction_id")}
END;`,
];

/**
 * Append-only tedi-drafted replies to a human's open decision-capture
 * question. A draft is a proposal only: it never answers the question. The
 * human answers through `work_interaction_responses`, citing the draft in
 * response `metadata.draftId` (with `draftOutcome` and `editRatio`) so draft
 * acceptance can be measured per turn type. Insert, no-update and no-delete
 * guards live in migration triggers.
 */
export const workInteractionReplyDrafts = sqliteTable(
	"work_interaction_reply_drafts",
	{
		id: text("id").primaryKey(),
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		interactionId: text("interaction_id").notNull(),
		drafterType: text("drafter_type", { enum: ["tedi"] as const }).notNull(),
		drafterId: text("drafter_id").notNull(),
		body: text("body").notNull(),
		rationale: text("rationale").notNull(),
		turnType: text("turn_type"),
		/**
		 * `review`: the human accepts, edits, or replaces the draft in Tedix OS.
		 * `auto`: the server judged it safe to send without review (policy
		 * autoSend on, drafter asserted a reversible next step, the session's
		 * consecutive auto budget not exhausted). Decided once at insert.
		 */
		delivery: text("delivery", { enum: ["review", "auto"] as const })
			.notNull()
			.default("review"),
		/**
		 * Audit of the Clef delivery gate that decided `delivery`: per-check
		 * probabilities and verdicts, or `unavailable` (failed closed to
		 * `review`). Null when the gate was not reached (an earlier autoSend
		 * guardrail already chose `review`) and on drafts before the gate.
		 */
		gate: text("gate", { mode: "json" }).$type<Record<string, JsonValue>>(),
		createdAt: text("created_at").notNull(),
	},
	(table) => [
		foreignKey({
			name: "fk_work_interaction_reply_draft_request",
			columns: [table.orgId, table.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		}).onDelete("restrict"),
		index("idx_work_interaction_reply_drafts_request").on(
			table.orgId,
			table.interactionId,
			table.createdAt,
		),
		check(
			"chk_work_interaction_reply_draft_body",
			sql`length(${table.body}) BETWEEN 1 AND 6000`,
		),
		check(
			"chk_work_interaction_reply_draft_rationale",
			sql`length(${table.rationale}) BETWEEN 1 AND 2000`,
		),
		check(
			"chk_work_interaction_reply_draft_turn_type",
			sql`${table.turnType} IS NULL OR length(${table.turnType}) BETWEEN 1 AND 64`,
		),
		check(
			"chk_work_interaction_reply_draft_delivery",
			sql`${table.delivery} IN ('review','auto')`,
		),
	],
);

/**
 * The server's verdict on whether a captured agent turn needs its user: one
 * row per decision-capture question, replaced when it is re-triaged. `fyi`
 * turns ask nothing of the user (status updates); `needs_you` turns ask for a
 * decision, fact, approval or action only the user can give, and `need` says
 * what in one plain line. Kept beside the question because its lifecycle
 * guards make the question's own metadata immutable.
 */
export const workInteractionAttention = sqliteTable(
	"work_interaction_attention",
	{
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		interactionId: text("interaction_id").notNull(),
		kind: text("kind", { enum: ["needs_you", "fyi"] as const }).notNull(),
		need: text("need"),
		/** Clef probability that the turn asks the user for something. */
		asks: real("asks"),
		decidedAt: text("decided_at").notNull(),
	},
	(table) => [
		primaryKey({
			name: "pk_work_interaction_attention",
			columns: [table.orgId, table.interactionId],
		}),
		foreignKey({
			name: "fk_work_interaction_attention_request",
			columns: [table.orgId, table.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		}).onDelete("cascade"),
		check(
			"chk_work_interaction_attention_kind",
			sql`${table.kind} IN ('needs_you','fyi')`,
		),
		check(
			"chk_work_interaction_attention_need",
			sql`${table.need} IS NULL OR length(${table.need}) BETWEEN 1 AND 240`,
		),
	],
);

/**
 * How an answer reached the session that asked: a hook wake, a supervisor
 * headless resume, a Codex queue or resume, the next prompt's context, or a
 * hand-off to the user's lead session. `legacy` marks answers recorded
 * before this ledger existed, whose delivery is unknown.
 */
export const WORK_INTERACTION_DELIVERY_VIA_VALUES = [
	"hook",
	"supervisor_resume",
	"codex_queue",
	"codex_resume",
	"prompt_context",
	"handoff",
	"legacy",
] as const;
export type WorkInteractionDeliveryVia =
	(typeof WORK_INTERACTION_DELIVERY_VIA_VALUES)[number];

/**
 * Whether an answer reached the session that asked. Responses stay immutable;
 * this sibling row records the first delivery and the first acknowledgement
 * (the session ran a turn on it), each written once.
 */
export const workInteractionDeliveries = sqliteTable(
	"work_interaction_deliveries",
	{
		orgId: text("org_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		responseId: text("response_id")
			.notNull()
			.references(() => workInteractionResponses.id, { onDelete: "cascade" }),
		interactionId: text("interaction_id").notNull(),
		deliveredAt: text("delivered_at"),
		deliveredVia: text("delivered_via", {
			enum: WORK_INTERACTION_DELIVERY_VIA_VALUES,
		}),
		acknowledgedAt: text("acknowledged_at"),
		/** Who took a hand-off, in plain words ("LEARN"). */
		handoffTo: text("handoff_to"),
		/** The Work Item the hand-off created. */
		handoffRef: text("handoff_ref"),
		updatedAt: text("updated_at").notNull(),
	},
	(table) => [
		primaryKey({
			name: "pk_work_interaction_deliveries",
			columns: [table.orgId, table.responseId],
		}),
		foreignKey({
			name: "fk_work_interaction_delivery_request",
			columns: [table.orgId, table.interactionId],
			foreignColumns: [workInteractions.orgId, workInteractions.id],
		}).onDelete("cascade"),
		index("idx_work_interaction_deliveries_request").on(
			table.orgId,
			table.interactionId,
		),
		check(
			"chk_work_interaction_delivery_via",
			sql`${table.deliveredVia} IS NULL OR ${table.deliveredVia} IN ('hook','supervisor_resume','codex_queue','codex_resume','prompt_context','handoff','legacy')`,
		),
		check(
			"chk_work_interaction_delivery_handoff_to",
			sql`${table.handoffTo} IS NULL OR length(${table.handoffTo}) BETWEEN 1 AND 80`,
		),
	],
);

/**
 * The columns a Work interaction row is read and returned with. Generated columns exist for
 * WHERE, ORDER BY and indexes only: select and `returning()` through this, never
 * the whole table, so they do not reach a caller or an API response.
 */
export const {
	source: _source,
	delegatedOwnerId: _interactionDelegatedOwnerId,
	...workInteractionStoredColumns
} = getColumns(workInteractions);

export type WorkInteraction = Omit<
	typeof workInteractions.$inferSelect,
	"source" | "delegatedOwnerId"
>;
export type WorkInteractionResponse =
	typeof workInteractionResponses.$inferSelect;
export type WorkInteractionReplyDraft =
	typeof workInteractionReplyDrafts.$inferSelect;
