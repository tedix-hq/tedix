import type {
	GetWorkInteractionInputSchema,
	RequestCover,
} from "@tedix/api-contract/schemas/work-interaction-queries";
import { SHARED_QUESTION_DECISION_PREFIX } from "@tedix/api-contract/utils/work-interaction-text";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import { listDecisionCardPresentations } from "@tedix/db/queries/work-items/card-presentation";
import { decisionSourcesReview } from "@tedix/db/queries/work-items/decision-sources";
import { getWorkItemCommentById } from "@tedix/db/queries/work-items/comments";
import { getWorkInteractionAttention } from "@tedix/db/queries/work-items/interaction-attention";
import { listWorkInteractionDeliveries } from "@tedix/db/queries/work-items/interaction-deliveries";
import { listWorkInteractionResponses } from "@tedix/db/queries/work-items/interaction-response-reads";
import { listWorkQuestionRecipients } from "@tedix/db/queries/work-items/interaction-reads";
import type { InteractionActor } from "@tedix/db/queries/work-items/interaction-creation";
import { listQuestionWithdrawals } from "@tedix/db/queries/work-items/outdated-questions";
import { outboundInteractionOverlays } from "@tedix/db/queries/work-items/outbound-overlays";
import { getLatestReplyDraft } from "@tedix/db/queries/work-items/reply-draft-reads";
import { listWorkOwnershipRecipients } from "@tedix/db/queries/work-items/route-ownership-request";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type * as z from "zod";
import type { BaseContext } from "../orpc";
import { connectionAccessPrompts } from "./work-interaction-connection-copy";
import { keyedCommentId } from "./work-items/comment-helpers";
import {
	effectiveState,
	type InteractionRow,
	requestOutput,
	responseOutput,
	storedGate,
	withWithdrawal,
} from "./work-interactions-shared";

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

export async function readWorkInteractionDetail(
	context: Pick<BaseContext, "db" | "env" | "waitUntil">,
	{
		orgId,
		request,
		actor,
		cover,
		isTarget,
		isCreator,
		canReadAsExecutor,
		responseLimit,
		responseCursor,
	}: Pick<
		z.output<typeof GetWorkInteractionInputSchema>,
		"responseLimit" | "responseCursor"
	> & {
		orgId: string;
		request: InteractionRow;
		actor: InteractionActor;
		cover: RequestCover | null;
		isTarget: boolean;
		isCreator: boolean;
		canReadAsExecutor: boolean;
	},
) {
	const { db } = context;
	const [rows, latestDraft, attention, deliveries, presentations] =
		await Promise.all([
			listWorkInteractionResponses(db, {
				orgId,
				interactionId: request.id,
				limit: responseLimit + 1,
				afterRespondedAt: responseCursor?.at,
				afterId: responseCursor?.id,
			}),
			canReadAsExecutor
				? null
				: getLatestReplyDraft(db, {
						orgId,
						interactionId: request.id,
					}),
			getWorkInteractionAttention(db, {
				orgId,
				interactionId: request.id,
			}),
			request.status === "resolved"
				? listWorkInteractionDeliveries(db, {
						orgId,
						interactionId: request.id,
					})
				: Promise.resolve([]),
			listDecisionCardPresentations(db, {
				orgId,
				personId: actor.type === "user" ? actor.id : null,
				requests: [request],
			}),
		]);
	const resolving =
		rows.find((row) => row.resolvesRequest) ??
		(request.status === "resolved" &&
		(responseCursor || rows.length > responseLimit)
			? (
					await listWorkInteractionResponses(db, {
						orgId,
						interactionId: request.id,
						resolvesRequest: true,
						limit: 1,
					})
				)[0]
			: undefined);
	const delivery = resolving
		? deliveries.find((row) => row.responseId === resolving.id)
		: undefined;
	// A tedi's auto reply answered for the user; they may still correct it.
	const correctable =
		request.status === "resolved" &&
		request.kind === "question" &&
		request.targetType === "user" &&
		resolving?.responderType === "tedi" &&
		resolving.metadata.draftOutcome === "auto";
	const [drafter] = latestDraft
		? await listTediDisplayNamesByIds(db, {
				organizationId: orgId,
				ids: [latestDraft.drafterId],
			})
		: [];
	const hasMore = rows.length > responseLimit;
	const data = rows.slice(0, responseLimit);
	const last = data.at(-1);
	const observedAt = new Date().toISOString();
	const state = effectiveState(request, observedAt);
	const groupId = request.metadata.questionGroupId;
	const groupRows =
		isCreator && request.workItemId && typeof groupId === "string"
			? await listWorkQuestionRecipients(db, {
					orgId,
					workItemId: request.workItemId,
					groupId,
					creatorType: actor.type,
					creatorId: actor.id,
				})
			: [];
	const decision =
		groupRows.length && request.workItemId
			? await getWorkItemCommentById(
					db,
					await keyedCommentId(
						orgId,
						request.workItemId,
						`${SHARED_QUESTION_DECISION_PREFIX}${groupId}`,
					),
					{ orgId, workItemId: request.workItemId },
				)
			: null;
	// The person asked can close a request its finished Work no longer needs.
	const closedWork =
		state === "open" &&
		!isCreator &&
		request.targetType === actor.type &&
		request.targetId === actor.id &&
		!!request.workItemId &&
		["completed", "cancelled"].includes(
			(await getWorkItemById(db, request.workItemId, orgId))?.disposition ?? "",
		);
	const ownershipRecipients =
		isCreator &&
		actor.type === "user" &&
		state === "open" &&
		request.kind === "coordination" &&
		request.workItemId &&
		request.targetType === "tedi" &&
		request.targetId
			? await listWorkOwnershipRecipients(db, {
					orgId,
					workItemId: request.workItemId,
					stewardId: request.targetId,
				})
			: undefined;
	const [[outbound], prompts, withdrawals] = await Promise.all([
		outboundInteractionOverlays(db, orgId, [request.id]),
		connectionAccessPrompts(context, [request]),
		listQuestionWithdrawals(db, orgId, [request]),
	]);
	const displayRequest = {
		...request,
		prompt: prompts.get(request.id) ?? request.prompt,
	};
	return {
		request: withWithdrawal(
			requestOutput(
				outbound
					? {
							...displayRequest,
							subject: outbound.subject,
							metadata: {
								...request.metadata,
								schema: "tedix.outbound.v1",
								outboundWorkItemId: outbound.workItemId,
								outboundStatus: outbound.status,
							},
						}
					: displayRequest,
				attention,
				resolving
					? {
							responderType: resolving.responderType,
							source: stringOrNull(resolving.metadata.source),
							sessionId: stringOrNull(resolving.metadata.sessionId),
							deliveredAt: delivery?.deliveredAt ?? null,
							deliveredVia: delivery?.deliveredVia ?? null,
							acknowledgedAt: delivery?.acknowledgedAt ?? null,
							handoffTo: delivery?.handoffTo ?? null,
						}
					: null,
				presentations[0]?.presentation,
			),
			withdrawals.get(request.id),
		),
		effectiveState: state,
		...(groupRows.length && typeof groupId === "string"
			? {
					questionGroup: {
						id: groupId,
						decisionRecorded:
							decision?.authorType === actor.type &&
							decision.authorId === actor.id,
						recipients: groupRows.flatMap((row) =>
							row.originalRecipientId
								? [
										{
											requestId: row.id,
											userId: row.originalRecipientId,
											hasReplied: row.hasReplied,
											state: effectiveState(row, observedAt),
											...(row.targetType !== "user" ||
											row.targetId !== row.originalRecipientId
												? { delegated: true as const }
												: {}),
										},
									]
								: [],
						),
					},
				}
			: {}),
		...(cover && state === "open" ? { cover } : {}),
		canRespond:
			((isTarget && (state === "open" || correctable)) ||
				(state === "open" &&
					cover?.coverUserId === actor.id &&
					!cover.stays)) &&
			(await decisionSourcesReview(db, orgId, request).then(
				(review) => review.current || Boolean(review.reviewable),
			)),
		canCancel: state === "open" && (isCreator || closedWork),
		ownershipRecipients,
		// A drafted reply is written for the person asked, not for their cover.
		latestDraft:
			latestDraft && cover?.coverUserId !== actor.id
				? {
						id: latestDraft.id,
						body: latestDraft.body,
						rationale: latestDraft.rationale,
						drafterId: latestDraft.drafterId,
						drafterName: drafter ? drafter.displayName || drafter.name : null,
						createdAt: latestDraft.createdAt,
						turnType: latestDraft.turnType,
						delivery: latestDraft.delivery,
						gate: storedGate(latestDraft.gate),
					}
				: null,
		resolvingResponse: resolving ? responseOutput(resolving) : undefined,
		responses: {
			data: data.map(responseOutput),
			nextCursor:
				hasMore && last ? { at: last.respondedAt, id: last.id } : null,
			hasMore,
		},
	};
}
