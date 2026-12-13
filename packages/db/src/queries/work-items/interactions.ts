import { LANE_FAILURE_DECISION_SOURCE } from "./lane-attempt-grants";
import { answersAsTarget } from "./delegated-approvals";
import { isFactsChangedReview } from "@tedix/api-contract/utils/deck-action-boundary";
import { auditWriteTable } from "../audit-delivery";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	booleanValue,
	coreStore,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import {
	interactionAuditTime,
	interactionColumns,
	interactionJsonType,
	removeInteractionPaths,
} from "./interaction-store";
import { WorkInteractionConditionSchema } from "@tedix/api-contract/schemas/work-interactions";
import { buildWorkDecisionContinuationStatement } from "./comments";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	buildSupersededDecisionStatements,
	retireDecisionReviews,
} from "./decision-review-retirement";
import {
	decisionSourcesCurrent,
	DECISION_SOURCE_CHANGED,
} from "./decision-sources";
import {
	recordCardCreationEdges,
	recordDecisionResolutionEdges,
} from "../decision-graph-writers";
import {
	CARD_SECRET_MESSAGE,
	containsCardSecret,
} from "@tedix/api-contract/utils/card-secrets";
import {
	and,
	asc,
	desc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../../query-client";
import { agentSessionRequests as d1AgentSessionRequests } from "../../schema/agent-session-requests";
import { nextInteractionDigestAt } from "./interaction-digests";
import { workItems as d1WorkItems } from "../../schema/work-items";
import {
	workInteractionAttention as d1WorkInteractionAttention,
	workInteractionDeliveries as d1WorkInteractionDeliveries,
	workInteractionResponses as d1WorkInteractionResponses,
	workInteractions as d1WorkInteractions,
	type WorkInteraction,
	type WorkInteractionKind,
	type WorkInteractionResponse,
	type WorkInteractionResponseKind,
	type WorkInteractionTargetType,
} from "../../schema/work-factory";
import { tedis as d1Tedis } from "../../schema/tedis";
import {
	WorkControlError,
	requireActivePrincipal,
	requireExternalSession,
	requireProject,
	requireWorkCase,
	requireWorkItem,
} from "./factory-validation";
import { noteWorkItemChange } from "../../core-store/work-change";
import { restoreExpiredWorkInteraction } from "@tedix/db/queries/work-items/interaction-expiry";

export type WorkInteractionAttentionRow =
	typeof d1WorkInteractionAttention.$inferSelect;

export type InteractionActor = {
	type: "user" | "tedi" | "external_agent" | "system";
	id: string;
	sessionId?: string;
	externalSessionKey?: string;
};
export async function validateActor(
	db: DbQueryClient,
	orgId: string,
	actor: InteractionActor,
) {
	await requireActivePrincipal(db, { orgId, type: actor.type, id: actor.id });
	if (actor.type === "external_agent") {
		if (!actor.sessionId || !actor.externalSessionKey)
			throw new WorkControlError(
				"INVALID_PRINCIPAL",
				"External interaction actor requires exact session fence",
			);
		await requireExternalSession(db, {
			orgId,
			principalId: actor.id,
			sessionId: actor.sessionId,
			externalSessionKey: actor.externalSessionKey,
		});
	}
}
export interface CreateWorkInteractionParams {
	id: string;
	orgId: string;
	workItemId?: string | null;
	caseId?: string | null;
	projectId?: string | null;
	kind: WorkInteractionKind;
	subject: string;
	prompt: string;
	creator: InteractionActor;
	targetType: WorkInteractionTargetType;
	targetId: string;
	dueAt?: string | null;
	expiresAt?: string | null;
	notificationReason?: "update" | "failure" | "blocked_approval";
	reviewAfterDays?: number;
	metadata?: Record<string, JsonValue>;
	now: string;
}
export const PROVIDER_SPEND_NOTICE_SCHEMA = "tedix.provider-spend-notice.v1";

export async function createWorkInteraction(
	db: DbQueryClient,
	p: CreateWorkInteractionParams,
): Promise<WorkInteraction> {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const isOrganizationSpendNotice =
		p.creator.type === "system" &&
		p.kind === "question" &&
		p.targetType === "user" &&
		p.metadata?.schema === PROVIDER_SPEND_NOTICE_SCHEMA;
	if (!p.workItemId && !p.caseId && !p.projectId && !isOrganizationSpendNotice)
		throw new WorkControlError(
			"NOT_FOUND",
			"Interaction requires work, case, or project context",
		);
	if (!p.targetType || !p.targetId)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Interaction requires an exact target type and id",
		);
	await validateActor(db, p.orgId, p.creator);
	await requireActivePrincipal(db, {
		orgId: p.orgId,
		type: p.targetType,
		id: p.targetId,
	});
	const [work] = await Promise.all([
		p.workItemId
			? requireWorkItem(db, p.orgId, p.workItemId)
			: Promise.resolve(),
		p.caseId ? requireWorkCase(db, p.orgId, p.caseId) : Promise.resolve(),
		p.projectId ? requireProject(db, p.orgId, p.projectId) : Promise.resolve(),
	]);
	// Reuse the existing create surface for recipient-authorized restore; source content wins.
	const restore = p.metadata?.restoreExpiry;
	if (restore !== undefined) {
		if (
			!restore ||
			typeof restore !== "object" ||
			Array.isArray(restore) ||
			typeof restore.interactionId !== "string" ||
			typeof restore.receiptId !== "string" ||
			typeof restore.expectedVersion !== "number" ||
			!Number.isInteger(restore.expectedVersion) ||
			p.creator.type !== "user" ||
			p.targetType !== "user" ||
			p.targetId !== p.creator.id
		)
			throw new WorkControlError(
				"NOT_ELIGIBLE",
				"Restore requires the addressed person and an exact receipt and version",
			);
		const restored = await restoreExpiredWorkInteraction(db, {
			orgId: p.orgId,
			interactionId: restore.interactionId,
			receiptId: restore.receiptId,
			expectedVersion: restore.expectedVersion,
			actor: p.creator,
			now: p.now,
			id: p.id,
		});
		const row =
			restored &&
			(await getWorkInteraction(db, {
				orgId: p.orgId,
				interactionId: restored.id,
			}));
		if (!row)
			throw new WorkControlError(
				"CONFLICT",
				"This expiry was already restored or changed",
			);
		return row;
	}
	const machineUpdate =
		p.targetType === "user" &&
		p.kind === "coordination" &&
		(p.creator.type === "tedi" || p.creator.type === "external_agent");
	const deadline = [p.dueAt, work?.deadline, work?.dueDate]
		.filter((at): at is string => Boolean(at))
		.sort()[0];
	const urgent =
		p.notificationReason === "failure" ||
		p.notificationReason === "blocked_approval" ||
		Boolean(deadline && Date.parse(deadline) - Date.parse(p.now) < 86_400_000);
	const metadata = { ...p.metadata };
	if (metadata.resolveWhen !== undefined) {
		const condition = WorkInteractionConditionSchema.safeParse(
			metadata.resolveWhen,
		);
		if (!condition.success)
			throw new WorkControlError(
				"NOT_ELIGIBLE",
				"Invalid interaction clearing condition",
			);
		await requireWorkItem(db, p.orgId, condition.data.workItemId);
	}
	if (
		p.creator.type !== "user" &&
		typeof metadata.blockerWorkItemId === "string" &&
		metadata.resolveWhen === undefined
	) {
		await requireWorkItem(db, p.orgId, metadata.blockerWorkItemId);
		metadata.resolveWhen = {
			kind: "blocker_resolved",
			workItemId: metadata.blockerWorkItemId,
		};
	}
	delete metadata.notification;
	delete metadata.followThrough;
	if (
		p.targetType === "user" &&
		p.kind !== "coordination" &&
		(p.creator.type === "tedi" || p.creator.type === "external_agent")
	) {
		metadata.followThrough = {
			reviewAt: new Date(
				Date.parse(p.now) + (p.reviewAfterDays ?? 3) * 86_400_000,
			).toISOString(),
		};
	}
	if (machineUpdate)
		metadata.notification = {
			state: urgent ? "immediate" : "deferred",
			reason: urgent
				? (p.notificationReason ?? "deadline_under_24h")
				: "quiet_batch",
			deliverAt: urgent ? p.now : nextInteractionDigestAt(p.now),
		};
	const creatorSessionId =
		p.creator.sessionId ??
		(p.creator.type === "user" &&
		typeof p.metadata?.agentSession === "string" &&
		p.metadata.agentSession.length <= 300
			? p.metadata.agentSession
			: null);
	// Exact content and source/session fences preserve distinct choices and private asks.
	const equivalent = and(
		eq(workInteractions.orgId, p.orgId),
		eq(workInteractions.status, "open"),
		sql`(${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${p.now})`,
		eq(workInteractions.creatorType, p.creator.type),
		eq(workInteractions.creatorId, p.creator.id),
		sql`${workInteractions.creatorSessionId} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${creatorSessionId}`,
		sql`${workInteractions.creatorExternalSessionKey} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.creator.externalSessionKey ?? null}`,
		sql`${workInteractions.workItemId} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.workItemId ?? null}`,
		sql`${workInteractions.caseId} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.caseId ?? null}`,
		sql`${workInteractions.projectId} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.projectId ?? null}`,
		eq(workInteractions.targetType, p.targetType),
		eq(workInteractions.targetId, p.targetId),
		eq(workInteractions.kind, p.kind),
		eq(workInteractions.subject, p.subject),
		eq(workInteractions.prompt, p.prompt),
		sql`${removeInteractionPaths(db, workInteractions.metadata, [["notification"], ["followThrough"]])} = ${removeInteractionPaths(db, jsonParameter(db, metadata), [["notification"], ["followThrough"]])}`,
		p.metadata?.blockerRouting
			? undefined
			: sql`${workInteractions.dueAt} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.dueAt ?? null} AND ${workInteractions.expiresAt} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${p.expiresAt ?? null}`,
	);
	const dedupe = ["question", "input"].includes(p.kind);
	const created = (
		await db
			.insert(workInteractions)
			.select(
				db
					.select({
						id: sql<string>`${p.id}`.as("id"),
						orgId: sql<string>`${p.orgId}`.as("org_id"),
						workItemId: sql<string | null>`${p.workItemId ?? null}`.as(
							"work_item_id",
						),
						caseId: sql<string | null>`${p.caseId ?? null}`.as("case_id"),
						projectId: sql<string | null>`${p.projectId ?? null}`.as(
							"project_id",
						),
						kind: sql<string>`${p.kind}`.as("kind"),
						status: sql<string>`'open'`.as("status"),
						subject: sql<string>`${p.subject}`.as("subject"),
						prompt: sql<string>`${p.prompt}`.as("prompt"),
						creatorType: sql<string>`${p.creator.type}`.as("creator_type"),
						creatorId: sql<string>`${p.creator.id}`.as("creator_id"),
						creatorSessionId: sql<string | null>`${creatorSessionId}`.as(
							"creator_session_id",
						),
						creatorExternalSessionKey: sql<
							string | null
						>`${p.creator.externalSessionKey ?? null}`.as(
							"creator_external_session_key",
						),
						targetType: sql<string>`${p.targetType}`.as("target_type"),
						targetId: sql<string>`${p.targetId}`.as("target_id"),
						dueAt: sql<string | null>`${p.dueAt ?? null}`.as("due_at"),
						expiresAt: sql<string | null>`${p.expiresAt ?? null}`.as(
							"expires_at",
						),
						resolutionFence: sql<null>`NULL`.as("resolution_fence"),
						createdAt: sql<string>`${p.now}`.as("created_at"),
						version: sql<number>`1`.as("version"),
						metadata: sql<string>`${jsonParameter(db, metadata)}`.as(
							"metadata",
						),
					})
					.from(sql`(SELECT 1)`)
					.where(
						dedupe
							? sql`NOT EXISTS (SELECT 1 FROM ${workInteractions} WHERE ${equivalent})`
							: sql`1=1`,
					),
			)
			.onConflictDoNothing({
				target: [workInteractions.orgId, workInteractions.id],
			})
			.returning(interactionColumns(db))
	)[0];
	if (!created && dedupe) {
		const [existing] = await db
			.select(interactionColumns(db))
			.from(workInteractions)
			.where(equivalent)
			.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
			.limit(1);
		if (existing) return existing;
	}
	if (!created) {
		const existing = await getWorkInteraction(db, {
			orgId: p.orgId,
			interactionId: p.id,
		});
		if (
			!existing ||
			existing.creatorType !== p.creator.type ||
			existing.creatorId !== p.creator.id ||
			existing.kind !== p.kind ||
			existing.workItemId !== (p.workItemId ?? null) ||
			existing.caseId !== (p.caseId ?? null) ||
			existing.projectId !== (p.projectId ?? null)
		)
			throw new WorkControlError(
				"CONFLICT",
				"Interaction ID already belongs to another request",
			);
		// A retry must preserve answers, revisions, delegation and notification state.
		return existing;
	}
	noteWorkItemChange(created.orgId, created.workItemId);
	await recordCardCreationEdges(db, created, work);
	return created;
}

export interface RespondWorkInteractionParams {
	id: string;
	/** Internal owner-store mirror; never accepted from a public input. */
	resolutionFence?: string;
	orgId: string;
	interactionId: string;
	expectedVersion: number;
	responder: {
		type: WorkInteractionTargetType;
		id: string;
		sessionId?: string;
		externalSessionKey?: string;
	};
	responseKind: WorkInteractionResponseKind;
	body: string;
	artifactRef?: string | null;
	artifactVersion?: string | null;
	artifactDigest?: string | null;
	resolvesRequest: boolean;
	metadata?: Record<string, JsonValue>;
	now: string;
}
/** Mirrors the kind check in `work_interaction_response_insert_guard`. */
const RESPONSE_KINDS_BY_REQUEST_KIND: Record<
	WorkInteractionKind,
	readonly WorkInteractionResponseKind[]
> = {
	question: ["answer"],
	input: ["input_provided"],
	handoff: ["handoff_accepted", "handoff_declined"],
	coordination: ["coordination_update"],
};
/**
 * The tedi auto reply that resolved a user's question, when the question is
 * resolved and that is how; null otherwise. Such a question still takes the
 * asked user's correction (a non-resolving answer naming it).
 */
export async function autoReplyToCorrect(
	db: DbQueryClient,
	request: Pick<
		WorkInteraction,
		"orgId" | "id" | "status" | "kind" | "targetType"
	>,
): Promise<WorkInteractionResponse | null> {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	if (
		request.status !== "resolved" ||
		request.kind !== "question" ||
		request.targetType !== "user"
	)
		return null;
	const [row] = await db
		.select()
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, request.orgId),
				eq(workInteractionResponses.interactionId, request.id),
				eq(workInteractionResponses.resolvesRequest, true),
				eq(workInteractionResponses.responderType, "tedi"),
				sql`${jsonRead(db, workInteractionResponses.metadata, ["draftOutcome"])}='auto'`,
			),
		)
		.limit(1);
	return row ?? null;
}

export async function respondToWorkInteraction(
	db: DbQueryClient,
	p: RespondWorkInteractionParams,
): Promise<WorkInteractionResponse> {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const workInteractionDeliveries = coreTable(db, d1WorkInteractionDeliveries);
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const auditEvents = auditWriteTable(db);
	if (containsCardSecret([p.body, p.metadata]))
		throw new WorkControlError("INVALID_TRANSITION", CARD_SECRET_MESSAGE);
	await validateActor(db, p.orgId, p.responder);
	const request = (
		await db
			.select(interactionColumns(db))
			.from(workInteractions)
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					eq(workInteractions.id, p.interactionId),
					eq(workInteractions.version, p.expectedVersion),
					sql`(${workInteractions.status}='open' AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${p.now}) OR ${workInteractions.status}='resolved')`,
				),
			)
			.limit(1)
	)[0];
	if (!request)
		throw new WorkControlError(
			"CONFLICT",
			"Interaction is no longer respondable",
		);
	noteWorkItemChange(p.orgId, request.workItemId);
	if (!(await answersAsTarget(db, p.orgId, request, p.responder)))
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Responder is not the request target",
		);
	if (
		request.creatorType === "system" &&
		request.targetType === "user" &&
		request.metadata.source === LANE_FAILURE_DECISION_SOURCE
	)
		throw new WorkControlError(
			"INVALID_TRANSITION",
			"Use Allow one more run to grant a lane retry.",
		);
	// A resolved question takes only the asked user's correction of a tedi's
	// auto reply; the trigger mirrors this.
	const corrects =
		request.status === "resolved"
			? await autoReplyToCorrect(db, request)
			: null;
	if (request.status === "resolved" && !corrects)
		throw new WorkControlError(
			"CONFLICT",
			"Interaction is no longer respondable",
		);
	const acceptedKinds = RESPONSE_KINDS_BY_REQUEST_KIND[request.kind];
	if (!acceptedKinds.includes(p.responseKind))
		throw new WorkControlError(
			"INVALID_TRANSITION",
			`A ${request.kind} request takes responseKind ${acceptedKinds.join(" or ")}, not ${p.responseKind}`,
		);
	const resolvesRequest = corrects ? false : p.resolvesRequest;
	const effect = p.metadata?.decisionEffect;
	const effectReceipt =
		effect && typeof effect === "object" && !Array.isArray(effect)
			? effect
			: null;
	// An effect may itself update a cited task. Its completion uses the source check
	// made at the persisted claim, never a client-supplied completion receipt alone.
	const claimedEffect =
		effectReceipt &&
		["succeeded", "failed"].includes(String(effectReceipt.status))
			? (
					await listWorkInteractionResponses(db, {
						orgId: p.orgId,
						interactionId: request.id,
						limit: 100,
					})
				).some((response) => {
					const started = response.metadata.decisionEffect;
					return (
						response.resolvedRequestVersion === p.expectedVersion &&
						response.responderType === p.responder.type &&
						response.responderId === p.responder.id &&
						started &&
						typeof started === "object" &&
						!Array.isArray(started) &&
						started.status === "started" &&
						started.kind === effectReceipt.kind
					);
				})
			: false;
	if (
		(resolvesRequest || effectReceipt?.status === "started") &&
		!claimedEffect &&
		!(await decisionSourcesCurrent(db, p.orgId, request, {
			reviewedThrough:
				typeof p.metadata?.reviewedChangesThrough === "string"
					? p.metadata.reviewedChangesThrough
					: undefined,
		}))
	)
		throw new WorkControlError("CONFLICT", DECISION_SOURCE_CHANGED);
	const laneAction = p.metadata?.laneAction;
	const follow = request.metadata.followThrough;
	const lane =
		request.metadata.laneHandoff ??
		(follow && typeof follow === "object" && !Array.isArray(follow)
			? follow.laneHandoff
			: undefined);
	const isLane = lane && typeof lane === "object" && !Array.isArray(lane);
	if (
		laneAction !== undefined &&
		(!isLane ||
			!["done", "snooze"].includes(String(laneAction)) ||
			p.responder.type !== "user" ||
			(laneAction === "snooze" ? resolvesRequest : !resolvesRequest))
	)
		throw new WorkControlError(
			"INVALID_TRANSITION",
			"Done resolves a lane ask; Snooze keeps it open for one day",
		);
	const metadata = corrects
		? { ...p.metadata, corrects: corrects.id }
		: (p.metadata ?? {});
	const accessGrants =
		request.metadata.connectionAccess &&
		resolvesRequest &&
		p.responseKind === "handoff_accepted"
			? await (
					await import("../connection-access-requests")
				).buildConnectionAccessGrantStatements(db, request, p.id, p.responder)
			: undefined;
	const resolutionFence = p.resolutionFence ?? crypto.randomUUID();
	const resolvedVersion = p.expectedVersion + 1;
	const responseInsert = db
		.insert(workInteractionResponses)
		.select(
			db
				.select({
					id: sql<string>`${p.id}`.as("id"),
					orgId: workInteractions.orgId,
					interactionId: workInteractions.id,
					resolvedRequestVersion: sql<number>`${resolvedVersion}`.as(
						"resolved_request_version",
					),
					resolutionFence: sql<string>`${resolutionFence}`.as(
						"resolution_fence",
					),
					responderType: sql<typeof p.responder.type>`${p.responder.type}`.as(
						"responder_type",
					),
					responderId: sql<string>`${p.responder.id}`.as("responder_id"),
					responderSessionId: sql<
						string | null
					>`${p.responder.sessionId ?? null}`.as("responder_session_id"),
					responderExternalSessionKey: sql<
						string | null
					>`${p.responder.externalSessionKey ?? null}`.as(
						"responder_external_session_key",
					),
					body: sql<string>`${p.body}`.as("body"),
					responseKind: sql<typeof p.responseKind>`${p.responseKind}`.as(
						"response_kind",
					),
					artifactRef: sql<string | null>`${p.artifactRef ?? null}`.as(
						"artifact_ref",
					),
					artifactVersion: sql<string | null>`${p.artifactVersion ?? null}`.as(
						"artifact_version",
					),
					artifactDigest: sql<string | null>`${p.artifactDigest ?? null}`.as(
						"artifact_digest",
					),
					resolvesRequest:
						sql<boolean>`${booleanValue(db, resolvesRequest)}`.as(
							"resolves_request",
						),
					metadata: sql<
						Record<string, JsonValue>
					>`${jsonParameter(db, metadata)}`.as("metadata"),
					respondedAt: sql<string>`${p.now}`.as("responded_at"),
				})
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
						eq(workInteractions.version, p.expectedVersion),
						accessGrants?.valid,
						corrects
							? eq(workInteractions.status, "resolved")
							: and(
									eq(workInteractions.status, "open"),
									sql`(${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${p.now})`,
								),
						// The target checked above (never null), fenced by the version;
						// the trigger re-checks the responder against it.
						and(
							eq(workInteractions.targetType, request.targetType!),
							eq(workInteractions.targetId, request.targetId!),
						),
					),
				),
		)
		.returning();
	let response: WorkInteractionResponse;
	try {
		const [responses] = await db.batch([
			responseInsert,
			// A closure that asks for no delivery (`metadata.delivery: "none"`) is
			// ledgered with the answer as already settled (no channel), so no
			// client wakes or hands off for it; the overlay reads the marker from
			// the answer. The receipt commits with the response or not at all.
			...(metadata.delivery === "none"
				? [
						db
							.insert(workInteractionDeliveries)
							.select(
								db
									.select({
										orgId: workInteractionResponses.orgId,
										responseId: workInteractionResponses.id,
										interactionId: workInteractionResponses.interactionId,
										deliveredAt: sql<string>`${p.now}`.as("delivered_at"),
										deliveredVia: sql<string | null>`${null}`.as(
											"delivered_via",
										),
										acknowledgedAt: sql<string | null>`${null}`.as(
											"acknowledged_at",
										),
										handoffTo: sql<string | null>`${null}`.as("handoff_to"),
										handoffRef: sql<string | null>`${null}`.as("handoff_ref"),
										updatedAt: sql<string>`${p.now}`.as("updated_at"),
									})
									.from(workInteractionResponses)
									.where(
										and(
											eq(workInteractionResponses.orgId, p.orgId),
											eq(workInteractionResponses.id, p.id),
											eq(
												workInteractionResponses.resolutionFence,
												resolutionFence,
											),
										),
									),
							)
							.onConflictDoNothing(),
					]
				: []),
			...(resolvesRequest && isFactsChangedReview(request)
				? buildSupersededDecisionStatements(
						db,
						{
							orgId: p.orgId,
							originalId: String(request.metadata.replacesDecisionId),
							reviewId: request.id,
							now: p.now,
							actorId: p.responder.id,
							actorType: p.responder.type,
						},
						sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id} AND r.resolution_fence=${resolutionFence} AND r.resolves_request=${booleanValue(db, true)})`,
					)
				: []),
			...((resolvesRequest || effectReceipt?.status === "started") &&
			request.metadata.delegatedApproval &&
			p.responder.type !== "user"
				? [
						db.insert(auditEvents).select(
							db
								.select({
									id: sql<string>`${`delegated-decision:${p.id}`}`.as("id"),
									organizationId: workInteractionResponses.orgId,
									actorId: workInteractionResponses.responderId,
									actorType: workInteractionResponses.responderType,
									action:
										sql<string>`${resolvesRequest ? "work_interaction.delegated_decision" : "work_interaction.delegated_decision_started"}`.as(
											"action",
										),
									resourceType: sql<string>`'work_interaction'`.as(
										"resource_type",
									),
									resourceId: workInteractionResponses.interactionId,
									metadata: sql<
										Record<string, JsonValue>
									>`${jsonParameter(db, { responseId: p.id, receipt: request.metadata.delegatedApproval, reason: p.body, cardAction: p.metadata?.cardAction ?? null })}`.as(
										"metadata",
									),
									timestamp: sql<Date>`${interactionAuditTime(db, p.now)}`.as(
										"timestamp",
									),
								})
								.from(workInteractionResponses)
								.where(
									and(
										eq(workInteractionResponses.orgId, p.orgId),
										eq(workInteractionResponses.id, p.id),
									),
								),
						),
					]
				: []),
			...(request.workItemId &&
			request.kind !== "coordination" &&
			resolvesRequest &&
			p.responder.type === "user" &&
			p.metadata?.delivery !== "none"
				? [
						buildWorkDecisionContinuationStatement(
							db,
							{
								orgId: p.orgId,
								workItemId: request.workItemId,
								kind: "answer",
								requestId: request.id,
								responseId: p.id,
								at: p.now,
								body: p.body,
							},
							sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id})`,
						),
					]
				: []),
			...(accessGrants?.statements ?? []),
			...(p.metadata?.cardAction === "ask_changes"
				? [
						db
							.update(workInteractions)
							.set({
								metadata: removeInteractionPaths(
									db,
									jsonWrite(
										db,
										workInteractions.metadata,
										["followThrough", "reviewAt"],
										p.now,
									),
									[["followThrough", "reviewWakeVersion"]],
								),
							})
							.where(
								and(
									eq(workInteractions.orgId, p.orgId),
									eq(workInteractions.id, p.interactionId),
									sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.id=${p.id} AND r.org_id=${p.orgId})`,
								),
							),
					]
				: []),
			...(isLane
				? [
						db
							.update(workInteractions)
							.set({
								metadata: jsonWrite(
									db,
									workInteractions.metadata,
									["followThrough", "snoozedUntil"],
									laneAction === "snooze"
										? new Date(Date.parse(p.now) + 86_400_000).toISOString()
										: p.now,
								),
							})
							.where(
								and(
									eq(workInteractions.orgId, p.orgId),
									eq(workInteractions.id, p.interactionId),
									sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id})`,
								),
							),
						db
							.update(agentSessionRequests)
							.set({
								status: resolvesRequest ? "done" : "waiting_on_user",
								statusChangedAt: p.now,
								updatedAt: p.now,
							})
							.where(
								and(
									eq(agentSessionRequests.organizationId, p.orgId),
									eq(agentSessionRequests.userId, p.responder.id),
									eq(
										agentSessionRequests.evidence,
										`/work/interactions/${p.interactionId}`,
									),
									sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id})`,
								),
							),
					]
				: []),
			db
				.update(workInteractions)
				.set({
					metadata: removeInteractionPaths(db, workInteractions.metadata, [
						["followThrough", "receipt"],
					]),
				})
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
						sql`${interactionJsonType(db, workInteractions.metadata, ["followThrough", "receipt"])} IS NOT NULL`,
						sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id} AND (r.resolves_request=${booleanValue(db, true)} OR ${jsonRead(db, sql`r.metadata`, ["corrects"])} IS NOT NULL))`,
					),
				),
		]);
		if (!responses[0]) throw new Error("lost race");
		response = responses[0];
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error);
		throw new WorkControlError(
			"CONFLICT",
			cause === "lost race" || /resolution race|stale/.test(cause)
				? "Interaction response lost its resolution race"
				: `Interaction response was rejected: ${cause}`,
		);
	}
	if (
		p.responder.type === "user" &&
		(resolvesRequest || corrects) &&
		request.kind !== "coordination"
	)
		await recordDecisionResolutionEdges(db, {
			orgId: p.orgId,
			cardId: request.id,
			decisionId: response.id,
			workItemId: request.workItemId,
			occurredAt: response.respondedAt,
			source: "card_resolution",
			evidenceRef: `work-interaction-response:${response.id}`,
			note: response.body,
		});
	if (resolvesRequest)
		await retireDecisionReviews(db, {
			orgId: p.orgId,
			originalId: request.id,
			now: p.now,
		});
	return response;
}
/** One explicit handoff by the human currently asked to answer, never impersonation. */
export async function delegateWorkInteraction(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		expectedVersion: number;
		actor: InteractionActor;
		tediId: string;
		now: string;
		/** Why the person handed it over; the tedi decides in its own name. */
		reason?: string;
		via?: "steward";
	},
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const tedis = coreTable(db, d1Tedis);
	if (p.actor.type !== "user")
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Only the requested human can delegate a question",
		);
	await validateActor(db, p.orgId, p.actor);
	await requireActivePrincipal(db, {
		orgId: p.orgId,
		type: "tedi",
		id: p.tediId,
	});
	const activeTedi = (
		await db
			.select({ id: tedis.id })
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, p.orgId),
					eq(tedis.id, p.tediId),
					eq(tedis.status, "active"),
					isNull(tedis.retiredAt),
				),
			)
			.limit(1)
	)[0];
	if (!activeTedi)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Question delegation requires an active tedi",
		);
	const request = await getWorkInteraction(db, {
		orgId: p.orgId,
		interactionId: p.interactionId,
	});
	if (
		!request ||
		request.targetType !== "user" ||
		request.targetId !== p.actor.id
	)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Only the request target can delegate it",
		);
	const row = (
		await db
			.update(workInteractions)
			.set({
				targetType: "tedi",
				targetId: p.tediId,
				metadata: {
					...request.metadata,
					delegation: {
						fromType: "user",
						fromId: p.actor.id,
						toTediId: p.tediId,
						delegatedAt: p.now,
						...(p.reason ? { reason: p.reason } : {}),
						...(p.via ? { via: p.via } : {}),
					},
				},
				version: sql`${workInteractions.version}+1`,
			})
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					eq(workInteractions.id, p.interactionId),
					eq(workInteractions.version, p.expectedVersion),
					eq(workInteractions.kind, "question"),
					eq(workInteractions.status, "open"),
					eq(workInteractions.targetType, "user"),
					eq(workInteractions.targetId, p.actor.id),
					sql`(${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${p.now})`,
				),
			)
			.returning(interactionColumns(db))
	)[0];
	if (!row)
		throw new WorkControlError("CONFLICT", "Question is no longer delegatable");
	return row;
}

export async function cancelWorkInteraction(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		expectedVersion: number;
		actor: InteractionActor;
		/** An active owner or admin may close any open question in the organization. */
		actorIsAdmin?: boolean;
		now: string;
	},
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const ownerWork = alias(coreTable(db, d1WorkItems), "owner_work");
	await validateActor(db, p.orgId, p.actor);
	const resolutionFence = crypto.randomUUID();
	const isCreator = and(
		eq(workInteractions.creatorType, p.actor.type),
		eq(workInteractions.creatorId, p.actor.id),
	);
	// The person or agent a question asks may withdraw it as well as its creator.
	const isRecipient = and(
		sql`${workInteractions.targetType} = ${p.actor.type}`,
		eq(workInteractions.targetId, p.actor.id),
	);
	// The accountable owner of the Work may close a request that asks one of the
	// Work's agents (a reminder), since only that agent can answer it.
	const isWorkOwnerOfAgentRequest = and(
		sql`${workInteractions.targetType} IN ('tedi', 'external_agent')`,
		exists(
			db
				.select({ one: sql`1` })
				.from(ownerWork)
				.where(
					and(
						eq(ownerWork.orgId, workInteractions.orgId),
						eq(ownerWork.id, workInteractions.workItemId),
						sql`${ownerWork.accountableOwnerType} = ${p.actor.type}`,
						eq(ownerWork.accountableOwnerId, p.actor.id),
					),
				),
		),
	);
	const row = (
		await db
			.update(workInteractions)
			.set({
				status: "cancelled",
				cancelledAt: p.now,
				resolutionFence,
				version: sql`${workInteractions.version}+1`,
			})
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					eq(workInteractions.id, p.interactionId),
					eq(workInteractions.version, p.expectedVersion),
					eq(workInteractions.status, "open"),
					...(p.actorIsAdmin
						? []
						: [or(isCreator, isRecipient, isWorkOwnerOfAgentRequest)]),
				),
			)
			.returning(interactionColumns(db))
	)[0];
	if (!row) {
		const current = (
			await db
				.select({
					status: workInteractions.status,
					version: workInteractions.version,
				})
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
					),
				)
				.limit(1)
		)[0];
		throw new WorkControlError(
			"CONFLICT",
			!current
				? "Interaction not found"
				: current.status !== "open"
					? `Interaction is already ${current.status}`
					: current.version !== p.expectedVersion
						? `Interaction changed (now version ${current.version}); reload and retry`
						: "Interaction is not cancellable by this actor: only its creator, the one it asks, or an owner or admin can close it",
		);
	}
	await retireDecisionReviews(db, {
		orgId: p.orgId,
		originalId: row.id,
		now: p.now,
	});
	noteWorkItemChange(p.orgId, row.workItemId);
	return row;
}
export interface SetWorkInteractionAttentionParams {
	orgId: string;
	interactionId: string;
	kind: WorkInteractionAttentionRow["kind"];
	need: string | null;
	asks: number | null;
	decidedAt: string;
}

/** Store (or replace) the attention verdict of one question. */
export async function setWorkInteractionAttention(
	db: DbQueryClient,
	p: SetWorkInteractionAttentionParams,
): Promise<void> {
	const workInteractionAttention = coreTable(db, d1WorkInteractionAttention);
	const values = {
		kind: p.kind,
		need: p.need,
		asks: p.asks,
		decidedAt: p.decidedAt,
	};
	await db
		.insert(workInteractionAttention)
		.values({ orgId: p.orgId, interactionId: p.interactionId, ...values })
		.onConflictDoUpdate({
			target: [
				workInteractionAttention.orgId,
				workInteractionAttention.interactionId,
			],
			set: values,
		});
}

/** The attention verdict of one question, or null when none was stored. */
export async function getWorkInteractionAttention(
	db: DbQueryClient,
	p: { orgId: string; interactionId: string },
): Promise<WorkInteractionAttentionRow | null> {
	const workInteractionAttention = coreTable(db, d1WorkInteractionAttention);
	return (
		(
			await db
				.select()
				.from(workInteractionAttention)
				.where(
					and(
						eq(workInteractionAttention.orgId, p.orgId),
						eq(workInteractionAttention.interactionId, p.interactionId),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}

export async function getWorkInteraction(
	db: DbQueryClient,
	p: { orgId: string; interactionId: string },
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return (
		(
			await db
				.select(interactionColumns(db))
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}

/** Canonical state only, including cards that no longer appear in the open inbox. */
export function listWorkInteractionRecipientStates(
	db: DbQueryClient,
	params: { orgId: string; recipientUserId: string; interactionIds: string[] },
) {
	const requests = coreTable(db, d1WorkInteractions);
	return db
		.select({
			id: requests.id,
			status: requests.status,
			version: requests.version,
			expiresAt: requests.expiresAt,
		})
		.from(requests)
		.where(
			and(
				eq(requests.orgId, params.orgId),
				eq(requests.targetType, "user"),
				eq(requests.targetId, params.recipientUserId),
				// D1 uses that cardinality to seek exact IDs rather than scan the recipient's history.
				coreStore(db) === "postgres"
					? anyIds(db, requests.id, params.interactionIds)
					: // bound-params: the owner designation permits at most ten IDs.
						inArray(requests.id, params.interactionIds),
			),
		);
}
export async function listWorkInteractionResponses(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		limit?: number;
		afterRespondedAt?: string;
		afterId?: string;
	},
) {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	return db
		.select()
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, p.orgId),
				eq(workInteractionResponses.interactionId, p.interactionId),
				p.afterRespondedAt
					? sql`(${workInteractionResponses.respondedAt}>${p.afterRespondedAt} OR (${workInteractionResponses.respondedAt}=${p.afterRespondedAt} AND ${workInteractionResponses.id}>${p.afterId ?? ""}))`
					: undefined,
			),
		)
		.orderBy(workInteractionResponses.respondedAt, workInteractionResponses.id)
		.limit(Math.min(p.limit ?? 100, 500));
}
/** Snoozing changes only follow-through display state, never the answer or version. */
export async function snoozeWorkInteraction(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		expectedVersion: number;
		actor: InteractionActor;
		until: string;
		now: string;
	},
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	await validateActor(db, p.orgId, p.actor);
	if (p.actor.type !== "user")
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Only the addressed person can snooze a card",
		);
	if (
		!Number.isFinite(Date.parse(p.until)) ||
		Date.parse(p.until) <= Date.parse(p.now)
	)
		throw new WorkControlError("NOT_ELIGIBLE", "Choose a future wake time");
	const [row] = await db
		.update(workInteractions)
		.set({
			metadata: jsonWrite(
				db,
				workInteractions.metadata,
				["followThrough", "snoozedUntil"],
				new Date(p.until).toISOString(),
			),
		})
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				eq(workInteractions.id, p.interactionId),
				eq(workInteractions.targetType, "user"),
				eq(workInteractions.targetId, p.actor.id),
				eq(workInteractions.version, p.expectedVersion),
				eq(workInteractions.status, "open"),
				or(
					isNull(workInteractions.expiresAt),
					sql`${workInteractions.expiresAt}>${p.now}`,
				),
			),
		)
		.returning(interactionColumns(db));
	if (!row)
		throw new WorkControlError(
			"CONFLICT",
			"The card changed or is not addressed to you",
		);
	return row;
}

/** The latest visible request for a person on a Work card. */
export async function readWorkChatQuestion(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		privateUserId: string | null;
		now: string;
	},
) {
	const interactions = coreTable(db, d1WorkInteractions);
	const [request] = await db
		.select({
			id: interactions.id,
			prompt: sql<
				string | null
			>`case when ${interactions.targetId} = ${input.privateUserId}
			then ${interactions.prompt} else null end`.as("chat_question"),
		})
		.from(interactions)
		.where(
			and(
				eq(interactions.orgId, input.orgId),
				eq(interactions.workItemId, input.workItemId),
				eq(interactions.targetType, "user"),
				eq(interactions.status, "open"),
				or(
					isNull(interactions.expiresAt),
					gt(interactions.expiresAt, input.now),
				),
				sql`coalesce(${jsonRead(db, interactions.metadata, ["notification", "state"])},'immediate') NOT IN ('deferred','bundled','suppressed')`,
			),
		)
		.orderBy(desc(interactions.createdAt), desc(interactions.id))
		.limit(1);
	return request ?? null;
}

/** Identifier-only projection for the MCP interaction event feed. */
export type RequestedWorkInteractionEventRow = Pick<
	WorkInteraction,
	| "id"
	| "workItemId"
	| "projectId"
	| "kind"
	| "targetType"
	| "targetId"
	| "creatorType"
	| "dueAt"
	| "createdAt"
>;

/** Org-scoped ascending keyset read; private content is never selected. */
export async function listRequestedWorkInteractionEvents(
	db: DbQueryClient,
	p: {
		orgId: string;
		laneRequestsOnly?: boolean;
		after: { at: string; id: string } | null;
		workItemId?: string;
		targetId?: string;
		kind?: WorkInteractionKind;
		limit: number;
	},
): Promise<RequestedWorkInteractionEventRow[]> {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return db
		.select({
			id: workInteractions.id,
			workItemId: workInteractions.workItemId,
			projectId: workInteractions.projectId,
			kind: workInteractions.kind,
			targetType: workInteractions.targetType,
			targetId: workInteractions.targetId,
			creatorType: workInteractions.creatorType,
			dueAt: workInteractions.dueAt,
			createdAt: workInteractions.createdAt,
		})
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				p.workItemId
					? eq(workInteractions.workItemId, p.workItemId)
					: undefined,
				p.targetId ? eq(workInteractions.targetId, p.targetId) : undefined,
				p.kind ? eq(workInteractions.kind, p.kind) : undefined,
				p.laneRequestsOnly
					? sql`${workInteractions.kind} = 'handoff' AND ${workInteractions.targetType} = 'user' AND ${workInteractions.workItemId} IS NOT NULL AND ${workInteractions.status} = 'open' AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt} > ${new Date().toISOString()}) AND ${jsonRead(db, workInteractions.metadata, ["laneRequest", "harness"])} IN ('codex','claude-code')`
					: undefined,
				sql`(${workInteractions.targetType}<>'user' OR coalesce(${jsonRead(db, workInteractions.metadata, ["notification", "state"])},'immediate') NOT IN ('deferred','bundled','suppressed'))`,
				p.after
					? sql`(${workInteractions.createdAt}>${p.after.at} OR (${workInteractions.createdAt}=${p.after.at} AND ${workInteractions.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
		.limit(p.limit);
}

/** Newest interaction position in the org, used to poll "from now". */
export async function getLatestWorkInteractionPosition(
	db: DbQueryClient,
	orgId: string,
): Promise<{ at: string; id: string } | null> {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const [row] = await db
		.select({ at: workInteractions.createdAt, id: workInteractions.id })
		.from(workInteractions)
		.where(eq(workInteractions.orgId, orgId))
		.orderBy(desc(workInteractions.createdAt), desc(workInteractions.id))
		.limit(1);
	return row ?? null;
}

/** ID-only response feed; joined parent scope is required for Work Item filters. */
export async function listWorkInteractionResponseEvents(
	db: DbQueryClient,
	p: {
		orgId: string;
		after: { at: string; id: string } | null;
		requestId?: string;
		workItemId?: string;
		responderType?: WorkInteractionTargetType;
		limit: number;
	},
) {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const workInteractions = coreTable(db, d1WorkInteractions);
	return db
		.select({
			id: workInteractionResponses.id,
			interactionId: workInteractionResponses.interactionId,
			responderType: workInteractionResponses.responderType,
			responderId: workInteractionResponses.responderId,
			respondedAt: workInteractionResponses.respondedAt,
			workItemId: workInteractions.workItemId,
		})
		.from(workInteractionResponses)
		.innerJoin(
			workInteractions,
			and(
				eq(workInteractions.orgId, workInteractionResponses.orgId),
				eq(workInteractions.id, workInteractionResponses.interactionId),
			),
		)
		.where(
			and(
				eq(workInteractionResponses.orgId, p.orgId),
				p.requestId
					? eq(workInteractionResponses.interactionId, p.requestId)
					: undefined,
				p.workItemId
					? eq(workInteractions.workItemId, p.workItemId)
					: undefined,
				p.responderType
					? eq(workInteractionResponses.responderType, p.responderType)
					: undefined,
				p.after
					? sql`(${workInteractionResponses.respondedAt}>${p.after.at} OR (${workInteractionResponses.respondedAt}=${p.after.at} AND ${workInteractionResponses.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(
			asc(workInteractionResponses.respondedAt),
			asc(workInteractionResponses.id),
		)
		.limit(p.limit);
}

/** Newest response position in the org, used to poll "from now". */
export async function getLatestWorkInteractionResponsePosition(
	db: DbQueryClient,
	orgId: string,
): Promise<{ at: string; id: string } | null> {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const [row] = await db
		.select({
			at: workInteractionResponses.respondedAt,
			id: workInteractionResponses.id,
		})
		.from(workInteractionResponses)
		.where(eq(workInteractionResponses.orgId, orgId))
		.orderBy(
			desc(workInteractionResponses.respondedAt),
			desc(workInteractionResponses.id),
		)
		.limit(1);
	return row ?? null;
}
