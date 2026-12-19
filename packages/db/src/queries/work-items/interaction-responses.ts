/** Record answers to Work interaction requests and list them. */
import { LANE_FAILURE_DECISION_SOURCE } from "./lane-attempt-grants";
import { answersAsTarget } from "./approval-actors";
import { isFactsChangedReview } from "@tedix/api-contract/utils/deck-action-boundary";
import { auditWriteTable } from "../audit-delivery";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	jsonParameter,
	jsonRead,
	jsonType,
	jsonWrite,
} from "../../core-store/dialect";
import {
	interactionAuditTime,
	interactionColumns,
	interactionJsonType,
	removeInteractionPaths,
} from "./interaction-store";
import { buildWorkDecisionContinuationStatement } from "./decision-continuation";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	buildSupersededDecisionStatements,
	retireDecisionReviews,
} from "./decision-review-retirement";
import {
	decisionSourcesCurrent,
	DECISION_SOURCE_CHANGED,
} from "./decision-sources";
import { recordDecisionResolutionEdges } from "../decision-graph-writers/card-resolution";
import {
	CARD_SECRET_MESSAGE,
	containsCardSecret,
} from "@tedix/api-contract/utils/card-secrets";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { agentSessionRequests as d1AgentSessionRequests } from "../../schema/agent-session-requests";
import {
	workInteractionDeliveries as d1WorkInteractionDeliveries,
	workInteractionResponses as d1WorkInteractionResponses,
	workInteractions as d1WorkInteractions,
	type WorkInteraction,
	type WorkInteractionKind,
	type WorkInteractionResponse,
	type WorkInteractionResponseKind,
	type WorkInteractionTargetType,
} from "../../schema/work-interactions";
import { WorkControlError } from "./factory-validation";
import { noteWorkItemChange } from "../../core-store/work-change";
import {
	D1ReadTimeoutError,
	isTransientD1ReadError,
} from "../../utils/d1-retry";
import { validateActor } from "./interactions";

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
const RESPONSE_GUARD_MESSAGE =
	/^(?:D1_ERROR: )?(interaction response lost resolution race|interaction response is stale or unauthorized|invalid interaction response state|interaction response kind does not match request|invalid response actor)(?:: SQLITE_CONSTRAINT(?:_TRIGGER)?)?$/;
const RESPONSE_RACE_MESSAGE = "Interaction response lost its resolution race";
/**
 * The tedi auto reply that resolved a user's question, when the question is
 * resolved and that is how; null otherwise. Such a question still takes the
 * asked user's correction (a non-resolving answer naming it).
 */
async function autoReplyToCorrect(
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
			request.metadata.source === "owner-comment-update" &&
				request.creatorType === p.responder.type &&
				request.creatorId === p.responder.id
				? `Responder is not the request target: this owner update is addressed to the run's ${request.targetType === "tedi" ? "tedi" : "agent"}, and only that run's own session can acknowledge it. A connection signed in as the owner who wrote it cannot; acknowledge from the run's agent session (for example \`tedix work interaction-respond\` with the run's TEDIX_AGENT_SESSION).`
				: `Responder is not the request target: only the ${request.targetType} it is addressed to can answer it`,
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
	const effectKindPath = ["decisionEffect", "kind"];
	const claimedEffect =
		typeof effectReceipt?.kind === "string" &&
		["succeeded", "failed"].includes(String(effectReceipt.status)) &&
		(
			await db
				.select({ id: workInteractionResponses.id })
				.from(workInteractionResponses)
				.where(
					and(
						eq(workInteractionResponses.orgId, p.orgId),
						eq(workInteractionResponses.interactionId, request.id),
						eq(
							workInteractionResponses.resolvedRequestVersion,
							p.expectedVersion,
						),
						eq(workInteractionResponses.responderType, p.responder.type),
						eq(workInteractionResponses.responderId, p.responder.id),
						eq(
							jsonRead(db, workInteractionResponses.metadata, [
								"decisionEffect",
								"status",
							]),
							"started",
						),
						eq(
							jsonType(db, workInteractionResponses.metadata, effectKindPath),
							"string",
						),
						eq(
							jsonRead(db, workInteractionResponses.metadata, effectKindPath),
							effectReceipt.kind,
						),
					),
				)
				.limit(1)
		).length > 0;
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
	let responses: WorkInteractionResponse[];
	try {
		[responses] = await db.batch([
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
	} catch (error) {
		if (error instanceof D1ReadTimeoutError) throw error;
		if (isTransientD1ReadError(error))
			throw new Error("Interaction response database temporarily unavailable", {
				cause: error,
			});
		let cause = error;
		for (let depth = 0; cause instanceof Error && depth < 8; depth++) {
			const guard = RESPONSE_GUARD_MESSAGE.exec(cause.message)?.[1];
			if (guard)
				throw new WorkControlError(
					"CONFLICT",
					guard === "interaction response lost resolution race" ||
						guard === "interaction response is stale or unauthorized"
						? RESPONSE_RACE_MESSAGE
						: "Interaction response was rejected",
				);
			cause = cause.cause;
		}
		throw new Error("Could not save interaction response", { cause: error });
	}
	const response = responses[0];
	if (!response) throw new WorkControlError("CONFLICT", RESPONSE_RACE_MESSAGE);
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

export async function hasWorkInteractionDecisionEffect(
	db: DbQueryClient,
	p: { orgId: string; interactionId: string },
): Promise<boolean> {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const [response] = await db
		.select({ id: workInteractionResponses.id })
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, p.orgId),
				eq(workInteractionResponses.interactionId, p.interactionId),
				isNotNull(
					jsonRead(db, workInteractionResponses.metadata, ["decisionEffect"]),
				),
			),
		)
		.limit(1);
	return response !== undefined;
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
