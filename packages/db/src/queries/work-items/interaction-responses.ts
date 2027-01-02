import {
	booleanValue,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/pg-sql";
import { agentSessionRequests } from "../../schema-pg/tables/external-agents";
import {
	workInteractionDeliveries,
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
/** Record answers to Work interaction requests. */
import { RecommendationAnswerSchema } from "@tedix/api-contract/schemas/os-recommendation-review";
import { LANE_FAILURE_DECISION_SOURCE } from "./lane-failure-decisions";
import { answersAsTarget } from "./approval-actors";
import { answersAsCover } from "./away-cover";
import { outboundInteractionOverlays } from "./outbound-overlays";
import { ownerUpdateHolder } from "./owner-updates";
import { workAttempts } from "../../schema-pg/tables/work";
import { isFactsChangedReview } from "@tedix/api-contract/utils/deck-action-boundary";
import { auditWriteTable } from "../audit-delivery/tables";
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
import { validateResponseDecisionSources } from "./interaction-decision-effects";
import { findAutoReplyToCorrect } from "./interaction-response-reads";
import { recordDecisionResolutionEdges } from "../decision-graph-writers/card-resolution";
import {
	CARD_SECRET_MESSAGE,
	containsCardSecret,
} from "@tedix/api-contract/utils/card-secrets";
import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DbQueryClient } from "../../query-client";
import {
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
import { validateActor } from "./interaction-creation";
import { closeAcceptedReviewStatements } from "./publish-review";
import { acceptsRunBlock, runBlockAnswerStatements } from "./run-block-answers";

export interface RespondWorkInteractionParams {
	id: string;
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

export async function respondToWorkInteraction(
	db: DbQueryClient,
	p: RespondWorkInteractionParams,
): Promise<WorkInteractionResponse> {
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
	if (request.metadata.recommendationWorkspaceId !== undefined) {
		if (p.responder.type !== "user" || p.responder.id !== request.targetId)
			throw new WorkControlError(
				"INVALID_PRINCIPAL",
				"Only the named reviewer can answer.",
			);
		if (
			!p.resolvesRequest ||
			!p.body.trim() ||
			!RecommendationAnswerSchema.safeParse(p.metadata?.cardAction).success
		)
			throw new WorkControlError(
				"INVALID_TRANSITION",
				"Choose Yes or No and add a reason.",
			);
	}
	const asTarget = await answersAsTarget(db, p.orgId, request, p.responder);
	const cover =
		!asTarget && request.status === "open"
			? await answersAsCover(db, p.orgId, request, p.responder, p.now)
			: null;
	if (!asTarget && !cover)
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
	// All generic callers (including automatic/delegated answers) must use the
	// outbound action's atomic save, never resolve only its request.
	if ((await outboundInteractionOverlays(db, p.orgId, [request.id])).length)
		throw new WorkControlError(
			"INVALID_TRANSITION",
			"Use the Outbound card to decide this draft; nothing was changed or sent.",
		);
	// A resolved question takes only the asked user's correction of a tedi's
	// auto reply; the trigger mirrors this.
	const corrects =
		request.status === "resolved"
			? await findAutoReplyToCorrect(db, request)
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
	const resolvesOrStartsEffect = await validateResponseDecisionSources(
		db,
		request,
		{
			responder: p.responder,
			metadata: p.metadata,
			resolvesRequest,
		},
	);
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
	// Only this store says who an answer was given for.
	const { coveredFor: _claimed, ...given } = p.metadata ?? {};
	const metadata: Record<string, JsonValue> = {
		...given,
		...(corrects ? { corrects: corrects.id } : {}),
		...(cover
			? { coveredFor: { userId: cover.awayUserId, name: cover.awayName } }
			: {}),
	};
	const accessGrants =
		request.metadata.connectionAccess &&
		resolvesRequest &&
		p.responseKind === "handoff_accepted"
			? await (
					await import("../connection-access/grant-statements")
				).buildConnectionAccessGrantStatements(db, request, p.id, p.responder)
			: undefined;
	const closesReview =
		resolvesRequest &&
		p.responseKind === "handoff_accepted" &&
		request.workItemId &&
		request.metadata.source === "work-run-block"
			? await closeAcceptedReviewStatements(db, {
					orgId: p.orgId,
					workItemId: request.workItemId,
					requestId: request.id,
					at: p.now,
					after: sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id} AND r.resolves_request=${booleanValue(true)})`,
				})
			: [];
	const closesHolder =
		resolvesRequest && request.metadata.connectionAccess
			? await (
					await import("../connection-access/grant-statements")
				).closeAccessCardHolderStatements(
					db,
					request,
					p.now,
					sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id} AND r.resolves_request=${booleanValue(true)})`,
				)
			: [];
	const answer = { ...p, resolvesRequest };
	// Only the run an owner update was written to may acknowledge it.
	const holder =
		request.metadata.source === "owner-comment-update"
			? ownerUpdateHolder(db, {
					...p,
					workItemId: request.workItemId!,
					at: p.now,
				})
			: undefined;
	const resolutionFence = crypto.randomUUID();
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
					resolvesRequest: sql<boolean>`${booleanValue(resolvesRequest)}`.as(
						"resolves_request",
					),
					metadata: sql<
						Record<string, JsonValue>
					>`${jsonParameter(metadata)}`.as("metadata"),
					respondedAt: sql<string>`${p.now}`.as("responded_at"),
				})
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.interactionId),
						eq(workInteractions.version, p.expectedVersion),
						accessGrants?.valid,
						holder &&
							sql`EXISTS (SELECT 1 FROM ${workAttempts} WHERE ${holder})`,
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
	let inserts:
		| readonly [typeof responseInsert]
		| readonly [BatchItem<"sqlite">, typeof responseInsert] = [responseInsert];
	if (holder) {
		// Settlement writes the run's row: share-lock it so it cannot finish
		// between the check and the insert. Nothing on the run changes.
		const lock = db
			.select({ id: workAttempts.id })
			.from(workAttempts)
			.where(holder);
		inserts = [
			(lock as typeof lock & { for(strength: "share"): typeof lock }).for(
				"share",
			),
			responseInsert,
		];
	}
	let responses: WorkInteractionResponse[];
	try {
		const results = await db.batch([
			...inserts,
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
						sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id} AND r.resolution_fence=${resolutionFence} AND r.resolves_request=${booleanValue(true)})`,
					)
				: []),
			...(resolvesOrStartsEffect &&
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
									>`${jsonParameter({ responseId: p.id, receipt: request.metadata.delegatedApproval, reason: p.body, cardAction: p.metadata?.cardAction ?? null })}`.as(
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
			// The next run reads this answer first. An agent's answer counts only
			// when it releases the Work a run stopped on.
			...(request.workItemId &&
			request.kind !== "coordination" &&
			resolvesRequest &&
			((p.responder.type === "user" && p.metadata?.delivery !== "none") ||
				acceptsRunBlock(request, answer))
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
			...closesReview,
			...closesHolder,
			...runBlockAnswerStatements(db, request, answer),
			...(p.metadata?.cardAction === "ask_changes"
				? [
						db
							.update(workInteractions)
							.set({
								metadata: removeInteractionPaths(
									db,
									jsonWrite(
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
						sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${p.orgId} AND r.id=${p.id} AND (r.resolves_request=${booleanValue(true)} OR ${jsonRead(sql`r.metadata`, ["corrects"])} IS NOT NULL))`,
					),
				),
		]);
		responses = results[inserts.length - 1] as WorkInteractionResponse[];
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
	if (!response) {
		const held =
			!holder ||
			(
				await db
					.select({ id: workAttempts.id })
					.from(workAttempts)
					.where(holder)
					.limit(1)
			).length > 0;
		throw new WorkControlError(
			"CONFLICT",
			held
				? RESPONSE_RACE_MESSAGE
				: "Only the run this owner update was written to can acknowledge it, while it still holds the Work. It stays unacknowledged.",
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
