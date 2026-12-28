import {
	anyIds,
	booleanValue,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/pg-sql";
import { organizations } from "../../schema-pg/tables/access";
import { workEvents, workItems } from "../../schema-pg/tables/work";
import {
	workInteractionCardRevisions,
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
import { recordPersistedCardCreationEdges } from "../decision-graph-writers/card-creation";
import { recordPersistedCardResolutionEdges } from "../decision-graph-writers/card-resolution";
import {
	OUTBOUND_SCHEMA,
	OutboundStateSchema,
	type OutboundState,
} from "@tedix/api-contract/schemas/outbound";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { batchNonEmpty } from "../../utils/batch";
import type { DbQueryClient } from "../../query-client";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import {
	buildCardRevisionLearningStatement,
	CardRevisionSecretError,
} from "./card-revisions";
import { noteWorkItemChange } from "../../core-store/work-change";

/** A JSON parameter, or SQL NULL; INSERT ... SELECT casts it to the target column. */
function jsonOrNull(db: object, value: unknown): SQL {
	return value == null ? sql`${null}` : jsonParameter(value);
}

export async function listOutbound(
	db: DbQueryClient,
	orgId: string,
	projectId: string | undefined,
	limit: number,
) {
	const rows = await db
		.select({
			id: workItems.id,
			projectId: workItems.projectId,
			title: workItems.title,
			version: workItems.version,
			metadata: workItems.metadata,
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.workKind, "outbound"),
				...(projectId ? [eq(workItems.projectId, projectId)] : []),
			),
		)
		.orderBy(desc(workItems.updatedAt), desc(workItems.createdAt))
		.limit(limit);
	return rows.flatMap((row) => {
		const parsed = OutboundStateSchema.safeParse(row.metadata?.outbound);
		return parsed.success
			? [
					{
						workItemId: row.id,
						projectId: row.projectId,
						title: row.title,
						version: row.version,
						outbound: parsed.data,
					},
				]
			: [];
	});
}

/** Work and its human card change under one D1 CAS; a stale click cannot claim a send. */
export async function saveOutbound(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		expectedVersion: number;
		expectedRequestVersion?: number;
		state: OutboundState;
		actor: {
			type: "user" | "tedi" | "external_agent" | "system";
			id: string;
			sessionId?: string;
			externalSessionKey?: string;
		};
		action: string;
		now: string;
		createInteraction?: boolean;
		revisionFeedback?: {
			summary?: string;
			keptHunks?: (typeof workInteractionCardRevisions.$inferInsert)["keptHunks"];
			parentRevision?: number;
		};
		response?: {
			body: string;
			feedback?: string;
			before: string;
			resolves: boolean;
			anchors?: (typeof workInteractionCardRevisions.$inferInsert)["anchors"];
			chips?: string[];
			fromRevision?: number;
		};
	},
) {
	noteWorkItemChange(p.orgId, p.workItemId);
	const nextVersion = p.expectedVersion + 1;
	if (containsCardSecret([p.state.draft, p.response, p.revisionFeedback]))
		throw new CardRevisionSecretError();
	const revisions = workInteractionCardRevisions;
	const transitionId = crypto.randomUUID();
	const finishingSend = ["sent", "send_unknown", "send_not_started"].includes(
		p.action,
	);
	const changed = sql`EXISTS (SELECT 1 FROM work_items WHERE org_id=${p.orgId} AND id=${p.workItemId} AND version=${nextVersion} AND ${jsonRead(sql`metadata`, ["outboundTransitionId"])}=${transitionId})`;
	const changeRequest = (column: string, kind: "text" | "json" = "text") =>
		sql`(SELECT ${column === "id" ? sql`id` : jsonRead(sql`metadata`, [column], kind)} FROM work_interaction_responses WHERE org_id=${p.orgId} AND interaction_id=${p.state.interactionId} AND ${jsonRead(sql`metadata`, ["cardAction"])}='ask_changes' ORDER BY resolved_request_version DESC,responded_at DESC,id DESC LIMIT 1)`;
	const statements: BatchItem<"sqlite">[] = [
		db
			.update(workItems)
			.set({
				workKind: "outbound",
				metadata: jsonWrite(
					jsonWrite(workItems.metadata, ["outbound"], p.state),
					["outboundTransitionId"],
					transitionId,
				),
				reviewerType: "tedi",
				reviewerId: p.state.reviewerTediId,
				updatedAt: p.now,
				version: nextVersion,
			})
			.where(
				and(
					eq(workItems.orgId, p.orgId),
					eq(workItems.id, p.workItemId),
					eq(workItems.version, p.expectedVersion),
					!finishingSend && p.state.stageExpiresAt
						? sql`${p.state.stageExpiresAt}>${p.now}`
						: undefined,
					finishingSend
						? sql`${jsonRead(workItems.metadata, ["outbound", "status"])}='sending'`
						: p.createInteraction
							? undefined
							: sql`EXISTS (SELECT 1 FROM work_interactions q WHERE q.org_id=${p.orgId} AND q.id=${p.state.interactionId} AND q.work_item_id=${p.workItemId} AND q.target_type='user' AND q.target_id=${p.state.ownerUserId} AND q.kind IN ('question','input') AND q.status='open' AND (q.expires_at IS NULL OR q.expires_at>${p.now}) ${p.expectedRequestVersion === undefined ? sql`` : sql`AND q.version=${p.expectedRequestVersion}`} ${p.action === "reject" ? sql`AND ${p.actor.type}='user' AND q.target_id=${p.actor.id}` : sql``})`,
				),
			)
			.returning({ id: workItems.id }),
		db.insert(workEvents).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					orgId: workItems.orgId,
					workItemId: sql<string>`${workItems.id}`.as("work_item_id"),
					eventType: sql<string>`'outbound.action'`.as("event_type"),
					actorType: sql<typeof p.actor.type>`${p.actor.type}`.as("actor_type"),
					actorId: sql<string>`${p.actor.id}`.as("actor_id"),
					actorSessionId: sql<string | null>`${p.actor.sessionId ?? null}`.as(
						"actor_session_id",
					),
					payload:
						sql`${jsonParameter({ action: p.action, draftRevision: p.state.draftRevision, sender: p.state.sender, connectionInstanceId: p.state.connectionInstanceId, providerReceipt: p.state.providerReceipt })}`.as(
							"payload",
						),
					occurredAt: sql<string>`${p.now}`.as("occurred_at"),
				})
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, p.orgId),
						eq(workItems.id, p.workItemId),
						changed,
					),
				),
		),
	];
	if (p.createInteraction)
		statements.push(
			db.insert(workInteractions).select(
				db
					.select({
						id: sql<string>`${p.state.interactionId}`.as("id"),
						orgId: workItems.orgId,
						workItemId: sql<string>`${workItems.id}`.as("work_item_id"),
						projectId: workItems.projectId,
						kind: sql<string>`'question'`.as("kind"),
						status: sql<string>`'open'`.as("status"),
						subject:
							sql<string>`${`Review ${p.state.draft.channel}: ${p.state.draft.subject || p.state.draft.recipient}`.slice(0, 300)}`.as(
								"subject",
							),
						prompt: sql<string>`${p.state.draft.body.slice(0, 20_000)}`.as(
							"prompt",
						),
						creatorType: sql<typeof p.actor.type>`${p.actor.type}`.as(
							"creator_type",
						),
						creatorId: sql<string>`${p.actor.id}`.as("creator_id"),
						creatorSessionId: sql<
							string | null
						>`${p.actor.sessionId ?? null}`.as("creator_session_id"),
						creatorExternalSessionKey: sql<
							string | null
						>`${p.actor.externalSessionKey ?? null}`.as(
							"creator_external_session_key",
						),
						targetType: sql<string>`'user'`.as("target_type"),
						targetId: sql<string>`${p.state.ownerUserId}`.as("target_id"),
						createdAt: sql<string>`${p.now}`.as("created_at"),
						expiresAt: sql<string | null>`${p.state.stageExpiresAt ?? null}`.as(
							"expires_at",
						),
						metadata:
							sql`${jsonParameter({ schema: OUTBOUND_SCHEMA, outboundWorkItemId: p.workItemId, decisionClass: p.state.draft.topic, channel: p.state.draft.channel, personId: p.state.draft.recipient, proposerTediId: p.state.reviewerTediId })}`.as(
								"metadata",
							),
					})
					.from(workItems)
					.where(
						and(
							eq(workItems.orgId, p.orgId),
							eq(workItems.id, p.workItemId),
							changed,
						),
					),
			),
		);
	let responseId: string | undefined;
	if (p.response) {
		const response = p.response;
		responseId = crypto.randomUUID();
		statements.push(
			db.insert(workInteractionResponses).select(
				db
					.select({
						id: sql<string>`${responseId}`.as("id"),
						orgId: workInteractions.orgId,
						interactionId: sql<string>`${workInteractions.id}`.as(
							"interaction_id",
						),
						resolvedRequestVersion:
							sql<number>`${workInteractions.version} + 1`.as(
								"resolved_request_version",
							),
						resolutionFence: sql<string>`${crypto.randomUUID()}`.as(
							"resolution_fence",
						),
						responderType: sql<typeof p.actor.type>`${p.actor.type}`.as(
							"responder_type",
						),
						responderId: sql<string>`${p.actor.id}`.as("responder_id"),
						responseKind:
							sql<string>`CASE WHEN ${workInteractions.kind}='input' THEN 'input_provided' ELSE 'answer' END`.as(
								"response_kind",
							),
						body: sql<string>`${response.body}`.as("body"),
						resolvesRequest:
							sql<boolean>`${booleanValue(response.resolves)}`.as(
								"resolves_request",
							),
						respondedAt: sql<string>`${p.now}`.as("responded_at"),
						metadata:
							sql`${jsonParameter({ schema: OUTBOUND_SCHEMA, action: p.action, ...(p.action === "feedback" ? { cardAction: "ask_changes", instruction: response.feedback, anchors: response.anchors ?? [], chips: response.chips ?? [], fromRevision: response.fromRevision ?? p.state.draftRevision } : {}), before: response.before, after: response.body, feedback: response.feedback ?? null, draftRevision: p.state.draftRevision, source: "os-outbound" })}`.as(
								"metadata",
							),
					})
					.from(workInteractions)
					.where(
						and(
							eq(workInteractions.orgId, p.orgId),
							eq(workInteractions.id, p.state.interactionId),
							finishingSend
								? sql`${workInteractions.status}='open' AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${p.now})`
								: undefined,
							changed,
						),
					),
			),
		);
	}
	const revisionId = crypto.randomUUID();
	// A legacy draft's first revision belongs to its original writer, not
	// the person rejecting it. Keep this check and insertion in the same batch.
	const initialRevision = sql`NOT EXISTS (SELECT 1 FROM work_interaction_card_revisions WHERE org_id=${p.orgId} AND request_id=${p.state.interactionId})`;
	statements.push(
		db.insert(revisions).select(
			db
				.select({
					id: sql<string>`${revisionId}`.as("id"),
					orgId: workInteractions.orgId,
					requestId: sql<string>`${workInteractions.id}`.as("request_id"),
					revision:
						sql<number>`coalesce((SELECT max(revision) FROM work_interaction_card_revisions WHERE org_id=${p.orgId} AND request_id=${p.state.interactionId}),0)+1`.as(
							"revision",
						),
					body: sql<string>`${p.state.draft.body}`.as("body"),
					field: sql<string>`'draft'`.as("field"),
					anchors: sql<
						(typeof workInteractionCardRevisions.$inferInsert)["anchors"]
					>`${changeRequest("anchors", "json")}`.as("anchors"),
					summary: sql<
						string | null
					>`${p.revisionFeedback?.summary ?? null}`.as("summary"),
					keptHunks: sql<
						(typeof workInteractionCardRevisions.$inferInsert)["keptHunks"]
					>`${jsonOrNull(db, p.revisionFeedback?.keptHunks)}`.as("kept_hunks"),
					learningEventId: sql<string>`${crypto.randomUUID()}`.as(
						"learning_event_id",
					),
					parentRevision: sql<
						number | null
					>`coalesce(${p.revisionFeedback?.parentRevision ?? null}, (SELECT max(revision) FROM work_interaction_card_revisions WHERE org_id=${p.orgId} AND request_id=${p.state.interactionId}))`.as(
						"parent_revision",
					),
					cause: sql<
						"initial" | "human_edit" | "agent_rewrite" | "restore"
					>`CASE WHEN NOT EXISTS (SELECT 1 FROM work_interaction_card_revisions WHERE org_id=${p.orgId} AND request_id=${p.state.interactionId}) THEN 'initial' WHEN ${p.action}='restore' THEN 'restore' WHEN ${p.actor.type}='user' THEN 'human_edit' ELSE 'agent_rewrite' END`.as(
						"cause",
					),
					actorType:
						sql<string>`CASE WHEN ${initialRevision} THEN ${p.state.author.type} ELSE ${p.actor.type} END`.as(
							"actor_type",
						),
					actorId:
						sql<string>`CASE WHEN ${initialRevision} THEN ${p.state.author.id} ELSE ${p.actor.id} END`.as(
							"actor_id",
						),
					actorSessionId: sql<
						string | null
					>`CASE WHEN ${initialRevision} THEN ${p.state.author.sessionId ?? null} ELSE ${p.actor.sessionId ?? null} END`.as(
						"actor_session_id",
					),
					instruction: sql<
						string | null
					>`${p.action === "restore" ? sql`${p.response?.feedback ?? null}` : changeRequest("instruction")}`.as(
						"instruction",
					),
					responseId: sql<string | null>`${changeRequest("id")}`.as(
						"response_id",
					),
					createdAt: sql<string>`${p.now}`.as("created_at"),
				})
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.state.interactionId),
						changed,
						sql`coalesce((SELECT body FROM work_interaction_card_revisions WHERE org_id=${p.orgId} AND request_id=${p.state.interactionId} ORDER BY revision DESC LIMIT 1),'')<>${p.state.draft.body}`,
					),
				),
		),
	);
	statements.push(buildCardRevisionLearningStatement(db, p.orgId, revisionId));
	const results = await db.batch(batchNonEmpty(statements));
	const saved = (results[0] as Array<{ id: string }>).length === 1;
	if (saved && p.createInteraction)
		await recordPersistedCardCreationEdges(db, p.orgId, p.state.interactionId);
	if (saved && responseId)
		await recordPersistedCardResolutionEdges(db, p.orgId, responseId);
	return saved;
}

export async function outboundApprovalHistory(
	db: DbQueryClient,
	orgId: string,
	ownerUserId: string,
) {
	const rows = await db
		.select({
			id: workInteractionResponses.id,
			body: workInteractionResponses.body,
			metadata: workInteractionResponses.metadata,
			at: workInteractionResponses.respondedAt,
			totalCount: sql<number>`count(*) over()`.as("total_count"),
		})
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, orgId),
				eq(workInteractionResponses.responderType, "user"),
				eq(workInteractionResponses.responderId, ownerUserId),
				sql`${jsonRead(workInteractionResponses.metadata, ["schema"])}=${OUTBOUND_SCHEMA}`,
				sql`${jsonRead(workInteractionResponses.metadata, ["action"])} IN ('approve_manual','approve_send')`,
			),
		)
		.orderBy(desc(workInteractionResponses.respondedAt))
		.limit(10);
	// Postgres returns count(*) as a bigint string.
	return rows.map((row) => ({ ...row, totalCount: Number(row.totalCount) }));
}

/** Surface overdue drafts without manufacturing a reviewer verdict or human approval. */
export async function sweepStuckOutboundReviews(
	db: DbQueryClient,
	p: { now: string; limit: number; scope?: { orgId: string; ids: string[] } },
) {
	const outbound = (field: string) =>
		jsonRead(workItems.metadata, ["outbound", field]);
	const requestedAt = sql`coalesce(${outbound("reviewRequestedAt")}, (SELECT max(occurred_at) FROM work_events e WHERE e.org_id=${workItems.orgId} AND e.work_item_id=${workItems.id} AND e.event_type='outbound.action'), ${workItems.updatedAt}, ${workItems.createdAt})`;
	const timeoutMinutes = sql`coalesce(${jsonRead(organizations.metadata, ["outboundReview", "reviewTimeoutMinutes"], "number")}, 30)`;
	const rows = await db
		.select({
			orgId: workItems.orgId,
			id: workItems.id,
			version: workItems.version,
			metadata: workItems.metadata,
		})
		.from(workItems)
		.innerJoin(organizations, eq(organizations.id, workItems.orgId))
		.where(
			and(
				p.scope
					? and(
							eq(workItems.orgId, p.scope.orgId),
							anyIds(workItems.id, p.scope.ids),
						)
					: undefined,
				eq(workItems.workKind, "outbound"),
				sql`${workItems.disposition} NOT IN ('completed','cancelled')`,
				sql`${outbound("status")} IN ('reviewing','feedback')`,
				sql`(${requestedAt})::timestamp + (${timeoutMinutes}) * interval '1 minute' <= (${p.now})::timestamp`,
				sql`EXISTS (SELECT 1 FROM work_interactions q WHERE q.org_id=${workItems.orgId} AND q.work_item_id=${workItems.id} AND q.id=${outbound("interactionId")} AND q.target_type='user' AND q.target_id=${outbound("ownerUserId")} AND q.kind IN ('question','input') AND q.status='open' AND (q.expires_at IS NULL OR q.expires_at>${p.now}))`,
			),
		)
		.orderBy(requestedAt, workItems.id)
		.limit(p.limit);
	let timedOut = 0;
	for (const row of rows) {
		const parsed = OutboundStateSchema.safeParse(row.metadata?.outbound);
		if (!parsed.success) continue;
		if (
			await saveOutbound(db, {
				orgId: row.orgId,
				workItemId: row.id,
				expectedVersion: row.version,
				state: {
					...parsed.data,
					status: "waiting_on_you",
					review: null,
					reviewTimedOutAt: p.now,
				},
				actor: { type: "system", id: "outbound-review-timeout" },
				action: "review_timed_out",
				now: p.now,
			})
		)
			timedOut++;
	}
	return {
		outboundReviewCandidates: rows.length,
		outboundReviewsTimedOut: timedOut,
	};
}
