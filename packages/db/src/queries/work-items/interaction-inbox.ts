import { coreTable } from "../../core-store/client";
import {
	anyIds,
	containsText,
	coreStore,
	jsonRead,
} from "../../core-store/dialect";
import { interactionJsonType } from "./interaction-store";
import {
	and,
	desc,
	eq,
	inArray,
	isNull,
	or,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";
import { batchNonEmpty } from "../../utils/batch";
import {
	buildOutboundInteractionOverlaysStatement,
	parseOutboundInteractionOverlayRows,
	type OutboundInteractionOverlay,
} from "./outbound-overlays";
import {
	buildDecisionCardPresentationsStatement,
	formatDecisionCardPresentationRows,
} from "./card-presentation";
import { buildLatestReplyDraftsStatement } from "./reply-draft-reads";
import { isReviewWork } from "./human-wait";
import {
	buildWorkItemTitlesByShortIdsStatement,
	matchWorkItemTitlesByShortIds,
	normalizeWorkItemShortIds,
} from "@tedix/db/queries/work-items/work-item-short-ids";
import { buildTediDisplayNamesByIdsStatement } from "../tedi-roster";
import { buildExternalAgentSessionHarnessesByIdsStatement } from "../external-agent-identity/session-state";
import { buildCardSourceWorkStatement } from "../decision-duplicates";
import type { DbQueryClient } from "../../query-client";
import { workItems as d1WorkItems } from "../../schema/work-items";
import {
	workInteractionAttention as d1WorkInteractionAttention,
	workInteractionDeliveries as d1WorkInteractionDeliveries,
	workInteractionResponses as d1WorkInteractionResponses,
	workInteractionDecisionHistory as d1WorkInteractionDecisionHistory,
	workInteractions as d1WorkInteractions,
	type WorkInteractionKind,
	type WorkInteractionTargetType,
} from "../../schema/work-interactions";
import { prefixedColumns } from "../../utils/select";
import { type InteractionActor } from "@tedix/db/queries/work-items/interactions";
import { type WorkInteractionAttentionRow } from "@tedix/db/queries/work-items/interaction-attention";
import { staleLaneFailureDecision } from "./lane-failure-decisions";
import { staleLaneReminder } from "@tedix/db/queries/work-items/interaction-expiry";

export type WorkInteractionUrgency = "now" | "later";
export async function listWorkInteractionInbox(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionIds?: string[];
		subjectSearch?: string;
		/** Organization audits must not select private captured session content. */
		excludeSessionCapture?: boolean;
		states?: Array<"open" | "resolved" | "cancelled" | "expired">;
		kinds?: WorkInteractionKind[];
		decisionKind?: "approval";
		workItemId?: string;
		projectId?: string;
		creatorType?: InteractionActor["type"];
		creatorId?: string;
		targetType?: WorkInteractionTargetType | null;
		targetId?: string | null;
		/** Also list requests addressed to this principal (the target user's lead agent). */
		alsoTarget?: { type: WorkInteractionTargetType; id: string };
		/**
		 * Triage urgency recorded at create time in `metadata.triage.urgency`.
		 * "later" also covers every interaction without triage, and every one
		 * whose stored attention is `fyi` (it asks nothing of the user), so the
		 * two values partition the inbox exactly.
		 */
		urgency?: WorkInteractionUrgency;
		cursor?: { at: string; id: string };
		limit?: number;
		observedAt: string;
	},
) {
	const workItems = coreTable(db, d1WorkItems);
	const workInteractionAttention = coreTable(db, d1WorkInteractionAttention);
	const workInteractionDeliveries = coreTable(db, d1WorkInteractionDeliveries);
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const {
		source: _source,
		delegatedOwnerId: _delegatedOwnerId,
		...requestColumns
	} = prefixedColumns(workInteractions, "work_interaction");
	const effective = sql<
		"open" | "resolved" | "cancelled" | "expired"
	>`CASE WHEN ${workInteractions.status}='open' AND ${workInteractions.expiresAt} IS NOT NULL AND ${workInteractions.expiresAt}<=${p.observedAt} THEN 'expired' ELSE ${workInteractions.status} END`;
	const limit = Math.min(p.limit ?? 50, 200);
	const urgency = sql`CASE WHEN ${jsonRead(db, workInteractions.metadata, ["notification", "state"])}='immediate' THEN 'now' WHEN ${workInteractionAttention.kind}='fyi' THEN 'later' ELSE COALESCE(${jsonRead(db, workInteractions.metadata, ["triage", "urgency"])},'later') END`;
	const resolution = alias(workInteractionResponses, "resolution");
	// Select the page before evaluating related decision history for each result.
	const inboxPage = db.$with("work_interaction_inbox_page").as(
		db
			.select({ id: workInteractions.id })
			.from(workInteractions)
			.leftJoin(
				workItems,
				and(
					eq(workItems.orgId, workInteractions.orgId),
					eq(workItems.id, workInteractions.workItemId),
				),
			)
			.leftJoin(
				workInteractionAttention,
				and(
					eq(workInteractionAttention.orgId, workInteractions.orgId),
					eq(workInteractionAttention.interactionId, workInteractions.id),
				),
			)
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					p.interactionIds
						? anyIds(db, workInteractions.id, p.interactionIds)
						: undefined,
					// Review deadlines belong to the Work's executor. Keep old reminders in audit history.
					p.targetType === "user"
						? sql`NOT (
							${isReviewWork(db)}
							AND ${workInteractions.creatorType} = 'system'
							AND COALESCE(${workInteractions.source}, '') = 'deadline-decisions'
						)`
						: undefined,
					p.excludeSessionCapture
						? sql`${jsonRead(db, workInteractions.metadata, ["schema"])} ${coreStore(db) === "postgres" ? sql`IS DISTINCT FROM` : sql`IS NOT`} 'tedix.decision-capture.v1'`
						: undefined,
					sql`(${workInteractions.status}<>'open' OR (NOT ${staleLaneReminder(db, p.observedAt)} AND NOT ${staleLaneFailureDecision(db, p.observedAt)}))`,
					sql`(${workInteractions.status}<>'open' OR ${workInteractions.id} NOT IN (
						SELECT ${jsonRead(db, sql`review.metadata`, ["replacesDecisionId"])} FROM work_interactions review
						WHERE review.org_id=${p.orgId}
						AND ${jsonRead(db, sql`review.metadata`, ["replacesDecisionId"])} IS NOT NULL
						AND ${jsonRead(db, sql`review.metadata`, ["decisionDeck", "classId"])}='decision-facts-changed'
						AND review.kind='question' AND review.creator_type='system' AND review.creator_id='tedix'
						AND review.status IN ('resolved','cancelled')))`,
					p.subjectSearch
						? containsText(
								db,
								sql`lower(${workInteractions.subject})`,
								p.subjectSearch.toLowerCase(),
							)
						: undefined,
					// bound-params: states is a closed four-value interaction-state enum
					p.states?.length ? inArray(effective, p.states) : undefined,
					// bound-params: kinds is a closed five-value interaction-kind enum
					p.kinds?.length ? inArray(workInteractions.kind, p.kinds) : undefined,
					p.decisionKind === "approval"
						? sql`(
					(${interactionJsonType(db, workInteractions.metadata, ["approvalOperation"])}='text'
					AND length(trim(${jsonRead(db, workInteractions.metadata, ["approvalOperation"])}))>0
					AND ${interactionJsonType(db, workInteractions.metadata, ["approvalTarget"])}='text'
					AND length(trim(${jsonRead(db, workInteractions.metadata, ["approvalTarget"])}))>0)
					OR ${jsonRead(db, workInteractions.metadata, ["decisionDeck", "kind"])}='approval'
				)`
						: undefined,
					p.workItemId
						? eq(workInteractions.workItemId, p.workItemId)
						: undefined,
					p.projectId
						? or(
								eq(workInteractions.projectId, p.projectId),
								eq(workItems.projectId, p.projectId),
							)
						: undefined,
					p.creatorType
						? eq(workInteractions.creatorType, p.creatorType)
						: undefined,
					p.creatorId ? eq(workInteractions.creatorId, p.creatorId) : undefined,
					or(
						p.alsoTarget
							? and(
									eq(workInteractions.targetType, p.alsoTarget.type),
									eq(workInteractions.targetId, p.alsoTarget.id),
								)
							: undefined,
						and(
							p.targetType
								? eq(workInteractions.targetType, p.targetType)
								: p.targetType === null
									? isNull(workInteractions.targetType)
									: undefined,
							p.targetId
								? eq(workInteractions.targetId, p.targetId)
								: p.targetId === null
									? isNull(workInteractions.targetId)
									: undefined,
							p.targetType === "user"
								? sql`coalesce(${jsonRead(db, workInteractions.metadata, ["notification", "state"])},'immediate') NOT IN ('deferred','bundled','suppressed')`
								: undefined,
							p.targetType === "user"
								? sql`(${workInteractions.status}<>'open' OR coalesce(${jsonRead(db, workInteractions.metadata, ["followThrough", "snoozedUntil"])},'')<=${p.observedAt})`
								: undefined,
						),
					),
					p.urgency === "now"
						? sql`${urgency}='now'`
						: p.urgency === "later"
							? sql`${urgency}<>'now'`
							: undefined,
					p.cursor
						? sql`(${workInteractions.createdAt}<${p.cursor.at} OR (${workInteractions.createdAt}=${p.cursor.at} AND ${workInteractions.id}<${p.cursor.id}))`
						: undefined,
				),
			)
			.orderBy(desc(workInteractions.createdAt), desc(workInteractions.id))
			.limit(limit + 1),
	);
	const rows = await db
		.with(inboxPage)
		.select({
			request: requestColumns,
			effectiveState: effective.as("effective_state"),
			workItem: {
				id: sql`${workItems.id}`
					.mapWith(workItems.id)
					.as("work_interaction_item_id"),
				title: sql`${workItems.title}`
					.mapWith(workItems.title)
					.as("work_interaction_item_title"),
				projectId: sql`${workItems.projectId}`
					.mapWith(workItems.projectId)
					.as("work_interaction_item_project_id"),
				disposition: sql`${workItems.disposition}`
					.mapWith(workItems.disposition)
					.as("work_interaction_item_disposition"),
			},
			responseCount:
				sql<number>`(SELECT COUNT(*) FROM work_interaction_responses response_count WHERE response_count.org_id=${workInteractions.orgId} AND response_count.interaction_id=${workInteractions.id})`.as(
					"response_count",
				),
			attentionKind: sql<
				WorkInteractionAttentionRow["kind"] | null
			>`${workInteractionAttention.kind}`.as("work_interaction_attention_kind"),
			attentionNeed: sql<string | null>`${workInteractionAttention.need}`.as(
				"work_interaction_attention_need",
			),
			resolution: {
				id: sql<string | null>`${resolution.id}`.as(
					"work_interaction_resolution_id",
				),
				responderType: sql<string | null>`${resolution.responderType}`.as(
					"work_interaction_resolution_by_type",
				),
				source: sql<
					string | null
				>`${jsonRead(db, resolution.metadata, ["source"])}`.as(
					"work_interaction_resolution_source",
				),
				sessionId: sql<
					string | null
				>`${jsonRead(db, resolution.metadata, ["sessionId"])}`.as(
					"work_interaction_resolution_session_id",
				),
				delivery: sql<
					string | null
				>`${jsonRead(db, resolution.metadata, ["delivery"])}`.as(
					"work_interaction_resolution_delivery",
				),
				deliveredAt: sql<
					string | null
				>`${workInteractionDeliveries.deliveredAt}`.as(
					"work_interaction_delivered_at",
				),
				deliveredVia: sql<
					string | null
				>`${workInteractionDeliveries.deliveredVia}`.as(
					"work_interaction_delivered_via",
				),
				acknowledgedAt: sql<
					string | null
				>`${workInteractionDeliveries.acknowledgedAt}`.as(
					"work_interaction_acknowledged_at",
				),
				handoffTo: sql<
					string | null
				>`${workInteractionDeliveries.handoffTo}`.as(
					"work_interaction_handoff_to",
				),
			},
		})
		.from(workInteractions)
		.innerJoin(inboxPage, eq(inboxPage.id, workInteractions.id))
		.leftJoin(
			workItems,
			and(
				eq(workItems.orgId, workInteractions.orgId),
				eq(workItems.id, workInteractions.workItemId),
			),
		)
		.leftJoin(
			workInteractionAttention,
			and(
				eq(workInteractionAttention.orgId, workInteractions.orgId),
				eq(workInteractionAttention.interactionId, workInteractions.id),
			),
		)
		// At most one response resolves a request (the resolution trigger).
		.leftJoin(
			resolution,
			and(
				eq(resolution.orgId, workInteractions.orgId),
				eq(resolution.interactionId, workInteractions.id),
				eq(resolution.resolvesRequest, true),
			),
		)
		.leftJoin(
			workInteractionDeliveries,
			and(
				eq(workInteractionDeliveries.orgId, resolution.orgId),
				eq(workInteractionDeliveries.responseId, resolution.id),
			),
		)
		.orderBy(desc(workInteractions.createdAt), desc(workInteractions.id));
	const hasMore = rows.length > limit;
	const data = rows.slice(0, limit);
	const last = data.at(-1);
	return {
		data,
		hasMore,
		nextCursor:
			hasMore && last
				? { at: last.request.createdAt, id: last.request.id }
				: null,
		observedAt: p.observedAt,
	};
}

function buildLastRelatedDecisionsStatement(
	db: DbQueryClient,
	orgId: string,
	interactionIds: readonly string[],
) {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractionDecisionHistory = coreTable(
		db,
		d1WorkInteractionDecisionHistory,
	);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const prior = alias(workInteractions, "p");
	const answer = alias(workInteractionResponses, "a");
	const sources = (metadata: SQLWrapper) =>
		coreStore(db) === "postgres"
			? sql`coalesce(nullif(${jsonRead(db, metadata, ["decisionSources"], "json")}, 'null'::jsonb), ${jsonRead(db, metadata, ["decisionDeck", "sources"], "json")})`
			: sql<string | null>`coalesce(
		nullif(${metadata} -> '$.decisionSources', 'null'),
		${metadata} -> '$.decisionDeck.sources')`;
	const cards = alias(workInteractions, "c");
	const candidateAnswer = alias(workInteractionResponses, "candidate_answer");
	const history = workInteractionDecisionHistory;
	const cardSources = sources(cards.metadata);
	const sourceValue = sql`CASE WHEN s.type = 'object' THEN s.value ELSE '{}' END`;
	const keys =
		coreStore(db) === "postgres"
			? sql`(
 SELECT jsonb_build_array('work', ${cards.workItemId})::text AS relation_key WHERE ${cards.workItemId} IS NOT NULL
 UNION
 SELECT jsonb_build_array('source', s.value->>'kind', s.value->>'id', s.value->>'tediId')::text
 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${cardSources})='array' THEN ${cardSources} ELSE '[]'::jsonb END) s(value)
 WHERE s.value->>'kind' IS NOT NULL AND s.value->>'id' IS NOT NULL
 ) relation_keys`
			: sql`(
		SELECT json_array('work', ${cards.workItemId}) AS relation_key
		WHERE ${cards.workItemId} IS NOT NULL
		UNION
		SELECT json_array('source', ${jsonRead(db, sourceValue, ["kind"])},
			${jsonRead(db, sourceValue, ["id"])}, ${jsonRead(db, sourceValue, ["tediId"])})
		FROM json_each(CASE WHEN json_type(${cardSources}) = 'array' THEN ${cardSources} ELSE '[]' END) s
		WHERE ${jsonRead(db, sourceValue, ["kind"])} IS NOT NULL AND ${jsonRead(db, sourceValue, ["id"])} IS NOT NULL
	) relation_keys`;
	// Seek one answer per key, then compare only those winners by answer time.
	const latestForKey = db
		.select({ id: history.responseId })
		.from(history)
		.where(
			and(
				eq(history.orgId, orgId),
				eq(history.targetType, cards.targetType),
				eq(history.targetId, cards.targetId),
				eq(history.relationKey, sql`relation_keys.relation_key`),
				sql`${history.interactionId} <> ${cards.id}`,
			),
		)
		.orderBy(desc(history.respondedAt), desc(history.responseId))
		.limit(1);
	const chosen = db
		.select({ id: candidateAnswer.id })
		.from(keys)
		.innerJoin(
			candidateAnswer,
			and(
				eq(candidateAnswer.orgId, orgId),
				eq(candidateAnswer.id, sql`(${latestForKey})`),
			),
		)
		.orderBy(desc(candidateAnswer.respondedAt), desc(candidateAnswer.id))
		.limit(1);
	return db
		.select({
			interactionId: sql<string>`${cards.id}`.as("interaction_id"),
			requestId: sql<string | null>`${prior.id}`.as("request_id"),
			subject: sql<string | null>`${prior.subject}`.as("subject"),
			body: sql<string | null>`${answer.body}`.as("body"),
			decidedAt: sql<string | null>`${answer.respondedAt}`.as("decided_at"),
		})
		.from(cards)
		.leftJoin(
			answer,
			and(eq(answer.orgId, orgId), eq(answer.id, sql`(${chosen})`)),
		)
		.leftJoin(
			prior,
			and(eq(prior.orgId, orgId), eq(prior.id, answer.interactionId)),
		)
		.where(and(eq(cards.orgId, orgId), anyIds(db, cards.id, interactionIds)))
		.limit(interactionIds.length);
}

function formatLastRelatedDecisionRows(
	rows: Awaited<ReturnType<typeof buildLastRelatedDecisionsStatement>>,
) {
	return rows.map((row) => ({
		interactionId: row.interactionId,
		decision:
			row.requestId === null
				? null
				: {
						requestId: row.requestId,
						subject: row.subject!,
						body: row.body!,
						decidedAt: row.decidedAt!,
					},
	}));
}

/**
 * Load all independent inbox enrichment sets in one database batch so Postgres
 * (single-connection Hyperdrive scope) pipelines them in one network round trip.
 */
export async function listWorkInteractionInboxEnrichment(
	db: DbQueryClient,
	input: {
		orgId: string;
		personId: string | null;
		requests: Array<{
			id: string;
			version: number;
			targetType: string | null;
			targetId: string | null;
			workItemId: string | null;
			creatorType: string;
			creatorId: string;
			creatorSessionId: string | null;
		}>;
		shortIds: readonly string[];
	},
) {
	type OutboundRows = Awaited<
		ReturnType<typeof buildOutboundInteractionOverlaysStatement>
	>;
	type PresentationRows = Awaited<
		ReturnType<typeof buildDecisionCardPresentationsStatement>
	>;
	type TediRows = Awaited<
		ReturnType<typeof buildTediDisplayNamesByIdsStatement>
	>;
	type ShortIdRows = Awaited<
		ReturnType<typeof buildWorkItemTitlesByShortIdsStatement>
	>;
	type SessionRows = Awaited<
		ReturnType<typeof buildExternalAgentSessionHarnessesByIdsStatement>
	>;
	type DraftRows = Awaited<ReturnType<typeof buildLatestReplyDraftsStatement>>;
	type DecisionRows = Awaited<
		ReturnType<typeof buildLastRelatedDecisionsStatement>
	>;
	type SourceWorkRows = Awaited<
		ReturnType<typeof buildCardSourceWorkStatement>
	>;

	if (!input.requests.length) {
		return {
			outboundRows: [] as OutboundInteractionOverlay[],
			presentations: [] as ReturnType<
				typeof formatDecisionCardPresentationRows
			>,
			tedis: [] as TediRows,
			references: [] as Array<{ shortId: string; title: string }>,
			sessions: [] as SessionRows,
			drafts: [] as DraftRows,
			decisions: [] as ReturnType<typeof formatLastRelatedDecisionRows>,
			sourceWork: new Map<string, string>(),
		};
	}

	const interactionIds = [...new Set(input.requests.map((r) => r.id))];
	const personalRequests = input.personId
		? input.requests.filter(
				(r) => r.targetType === "user" && r.targetId === input.personId,
			)
		: [];
	const presentationVersions = new Map(
		personalRequests.map((r) => [r.id, r.version]),
	);
	const tediIds = [
		...new Set(
			input.requests
				.filter((r) => r.creatorType === "tedi")
				.map((r) => r.creatorId),
		),
	];
	const normalizedShortIds = normalizeWorkItemShortIds(input.shortIds);
	const sessionIds = [
		...new Set(
			input.requests
				.filter(
					(r) =>
						r.creatorType === "external_agent" &&
						/^[0-9a-f-]{36}$/i.test(r.creatorSessionId ?? ""),
				)
				.map((r) => r.creatorSessionId!),
		),
	];
	const cardsWithoutWork = [
		...new Set(input.requests.filter((r) => !r.workItemId).map((r) => r.id)),
	];

	const statements: BatchItem<"sqlite">[] = [];
	const push = (stmt: BatchItem<"sqlite">) => {
		const index = statements.length;
		statements.push(stmt);
		return index;
	};

	const outboundIdx = push(
		buildOutboundInteractionOverlaysStatement(db, input.orgId, interactionIds),
	);
	const presentationIdx =
		input.personId && personalRequests.length
			? push(
					buildDecisionCardPresentationsStatement(db, {
						orgId: input.orgId,
						personId: input.personId,
						interactionIds: [...presentationVersions.keys()],
					}),
				)
			: -1;
	const tediIdx = tediIds.length
		? push(
				buildTediDisplayNamesByIdsStatement(db, {
					organizationId: input.orgId,
					ids: tediIds,
				}),
			)
		: -1;
	const shortIdIdx = normalizedShortIds.length
		? push(
				buildWorkItemTitlesByShortIdsStatement(db, {
					orgId: input.orgId,
					shortIds: normalizedShortIds,
				}),
			)
		: -1;
	const sessionIdx = sessionIds.length
		? push(
				buildExternalAgentSessionHarnessesByIdsStatement(db, {
					organizationId: input.orgId,
					sessionIds,
				}),
			)
		: -1;
	const draftIdx = push(
		buildLatestReplyDraftsStatement(db, input.orgId, interactionIds),
	);
	const decisionIdx = push(
		buildLastRelatedDecisionsStatement(db, input.orgId, interactionIds),
	);
	const sourceWorkIdx = cardsWithoutWork.length
		? push(buildCardSourceWorkStatement(db, input.orgId, cardsWithoutWork))
		: -1;

	const results = (await db.batch(batchNonEmpty(statements))) as unknown[];

	const sourceWork = new Map<string, string>();
	if (sourceWorkIdx >= 0) {
		for (const row of results[sourceWorkIdx] as SourceWorkRows) {
			sourceWork.set(row.cardId, row.workId);
		}
	}

	return {
		outboundRows: parseOutboundInteractionOverlayRows(
			results[outboundIdx] as OutboundRows,
		),
		presentations:
			presentationIdx >= 0
				? formatDecisionCardPresentationRows(
						results[presentationIdx] as PresentationRows,
						presentationVersions,
					)
				: [],
		tedis: tediIdx >= 0 ? (results[tediIdx] as TediRows) : [],
		references:
			shortIdIdx >= 0
				? matchWorkItemTitlesByShortIds(
						normalizedShortIds,
						results[shortIdIdx] as ShortIdRows,
					)
				: [],
		sessions: sessionIdx >= 0 ? (results[sessionIdx] as SessionRows) : [],
		drafts: results[draftIdx] as DraftRows,
		decisions: formatLastRelatedDecisionRows(
			results[decisionIdx] as DecisionRows,
		),
		sourceWork,
	};
}
