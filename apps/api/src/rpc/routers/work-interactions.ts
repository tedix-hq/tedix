import { organizationInteractionPilot } from "../../services/organization-interactions";
import { answersAsTarget } from "@tedix/db/queries/work-items/approval-actors";
import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { OwnershipDeliverySchema } from "@tedix/api-contract/schemas/work-interactions";
import { decisionSourcesReview } from "@tedix/db/queries/work-items/decision-sources";
import { listDecisionCardPresentations } from "@tedix/db/queries/work-items/card-presentation";
import { outboundRouter } from "./work-outbound";
import { outboundInteractionOverlays } from "@tedix/db/queries/work-items/outbound";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { hasAuthoritativeExternalWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { cancelWorkInteraction } from "@tedix/db/queries/work-items/interaction-transitions";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interactions";
import { getWorkInteractionAttention } from "@tedix/db/queries/work-items/interaction-attention";
import { listWorkInteractionResponses } from "@tedix/db/queries/work-items/interaction-response-reads";
import {
	listWorkOwnershipRecipients,
	routeWorkOwnershipRequest,
} from "@tedix/db/queries/work-items/route-ownership-request";
import { reviewWorkInteraction } from "@tedix/db/queries/work-items/interaction-reviews";
import { listWorkInteractionDeliveries } from "@tedix/db/queries/work-items/interaction-deliveries";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import { getLatestReplyDraft } from "@tedix/db/queries/work-items/reply-draft-reads";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { verifiedActiveUserMembership } from "./work-items-user-membership";
import { requireOwnerAdminWorkReader } from "./work-items/access-guards";
import {
	interactionsOs,
	readOs,
	writeOs,
	rethrowInteractionError,
	requestOutput,
	responseOutput,
	effectiveState,
	storedGate,
} from "./work-interactions-shared";
import { createProcedure } from "./work-interaction-create";
import { respondProcedure } from "./work-interaction-respond";
import {
	delegateProcedure,
	delegateToStewardProcedure,
} from "./work-interactions-delegation";
import {
	listInboxProcedure,
	listCliInboxProjectionProcedure,
} from "./work-interactions-inbox";
import {
	listOutboxProcedure,
	listAuditProcedure,
} from "./work-interactions-outbox";
import {
	listUndeliveredProcedure,
	ackDeliveryProcedure,
	recordDraftDeliveryProcedure,
} from "./work-interactions-delivery";
import {
	refreshDecisionSourcesProcedure,
	cardHistoryProcedure,
	listCardVersionsProcedure,
	rememberCardStyleProcedure,
	reviewCardStyleRuleProcedure,
	reviseCardProcedure,
	requestCardChangesProcedure,
	snoozeProcedure,
	dismissRemindersProcedure,
	regenerateCardProcedure,
	listDecidedForYouProcedure,
	reopenDelegatedApprovalProcedure,
} from "./work-interactions-cards";

const cancelProcedure = writeOs.cancel.handler(async ({ input, context }) => {
	const orgId = requireOrgId(context);
	const approvedMember =
		context.authType === "service-binding" && context.approvedToolUserId
			? await getMemberByUserId(context.db, orgId, context.approvedToolUserId)
			: undefined;
	if (
		context.approvedToolUserId &&
		(approvedMember?.status !== "active" ||
			!approvedMember.userId ||
			!["owner", "admin"].includes(approvedMember.role))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The approver is no longer an active owner or admin",
		);
	const actor = approvedMember?.userId
		? { type: "user" as const, id: approvedMember.userId }
		: await verifiedActiveWorkActor(context, orgId);
	const actorIsAdmin =
		Boolean(approvedMember) ||
		(actor.type === "user" &&
			["owner", "admin"].includes(
				(await verifiedActiveUserMembership(context, orgId)).role,
			));
	try {
		return requestOutput(
			await cancelWorkInteraction(context.db, {
				orgId,
				interactionId: input.requestId,
				expectedVersion: input.expectedRequestVersion,
				actor,
				actorIsAdmin,
				now: new Date().toISOString(),
			}),
		);
	} catch (error) {
		rethrowInteractionError(error);
	}
});

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

export const getProcedure = readOs.get.handler(async ({ input, context }) => {
	const orgId = requireOrgId(context);
	try {
		let request = await getWorkInteraction(context.db, {
			orgId,
			interactionId: input.requestId,
		});
		if (!request)
			throw createError(ErrorCodes.NOT_FOUND, "Work interaction not found");
		const actor = await verifiedActiveWorkActor(
			context,
			orgId,
			"Reading a Work request",
		);
		const isTarget = await answersAsTarget(context.db, orgId, request, actor);
		const isCreator =
			request.creatorType === actor.type && request.creatorId === actor.id;
		const delegatedOwner = DelegatedApprovalReceiptSchema.safeParse(
			request.metadata.delegatedApproval,
		).data?.ownerId;
		let canReadAsExecutor = false;
		if (
			!isTarget &&
			!isCreator &&
			!(actor.type === "user" && delegatedOwner === actor.id)
		) {
			if (request.metadata.schema === "tedix.decision-capture.v1")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"You are neither the recipient nor the creator of this private session question. Use your request inbox or outbox instead.",
				);
			canReadAsExecutor =
				actor.type === "external_agent" &&
				!!request.workItemId &&
				(await hasAuthoritativeExternalWorkItemAttempt(context.db, {
					orgId,
					workItemId: request.workItemId,
					executorId: actor.id,
					sessionId: actor.sessionId,
					externalSessionKey: actor.externalSessionKey,
				}));
			if (!canReadAsExecutor)
				await requireOwnerAdminWorkReader(
					context,
					orgId,
					"This request is outside your inbox and outbox. A Work event or wake does not grant access to the request. Use list_work_interactions or list_work_interaction_outbox for requests you can open. Reading another participant's Work request",
				);
		}
		const pilot = organizationInteractionPilot(context.env, request);
		const history = pilot
			? await pilot.organizationInteractionRead(orgId, request.id, {
					limit: input.responseLimit + 1,
					after: input.responseCursor,
				})
			: null;
		if (history) request = history.interaction;
		const [rows, latestDraft, attention, deliveries, presentations] =
			await Promise.all([
				history
					? Promise.resolve(history.responses)
					: listWorkInteractionResponses(context.db, {
							orgId,
							interactionId: request.id,
							limit: input.responseLimit + 1,
							afterRespondedAt: input.responseCursor?.at,
							afterId: input.responseCursor?.id,
						}),
				canReadAsExecutor
					? null
					: getLatestReplyDraft(context.db, {
							orgId,
							interactionId: request.id,
						}),
				getWorkInteractionAttention(context.db, {
					orgId,
					interactionId: request.id,
				}),
				history
					? Promise.resolve(history.deliveries)
					: request.status === "resolved"
						? listWorkInteractionDeliveries(context.db, {
								orgId,
								interactionId: request.id,
							})
						: Promise.resolve([]),
				listDecisionCardPresentations(context.db, {
					orgId,
					personId: actor.type === "user" ? actor.id : null,
					requests: [request],
				}),
			]);
		const resolving = rows.find((row) => row.resolvesRequest);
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
			? await listTediDisplayNamesByIds(context.db, {
					organizationId: orgId,
					ids: [latestDraft.drafterId],
				})
			: [];
		const hasMore = rows.length > input.responseLimit;
		const data = rows.slice(0, input.responseLimit);
		const last = data.at(-1);
		const observedAt = new Date().toISOString();
		const state = effectiveState(request, observedAt);
		const ownershipRecipients =
			isCreator &&
			actor.type === "user" &&
			state === "open" &&
			request.kind === "coordination" &&
			request.workItemId &&
			request.targetType === "tedi" &&
			request.targetId
				? await listWorkOwnershipRecipients(context.db, {
						orgId,
						workItemId: request.workItemId,
						stewardId: request.targetId,
					})
				: undefined;
		const [outbound] = await outboundInteractionOverlays(context.db, orgId, [
			request.id,
		]);
		return {
			request: requestOutput(
				outbound
					? {
							...request,
							subject: outbound.subject,
							metadata: {
								...request.metadata,
								schema: "tedix.outbound.v1",
								outboundWorkItemId: outbound.workItemId,
								outboundStatus: outbound.status,
							},
						}
					: request,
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
			effectiveState: state,
			canRespond:
				isTarget &&
				(state === "open" || correctable) &&
				(await decisionSourcesReview(context.db, orgId, request).then(
					(review) => review.current || Boolean(review.reviewable),
				)),
			canCancel: isCreator && state === "open",
			ownershipRecipients,
			latestDraft: latestDraft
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
			responses: {
				data: data.map(responseOutput),
				nextCursor:
					hasMore && last ? { at: last.respondedAt, id: last.id } : null,
				hasMore,
			},
		};
	} catch (error) {
		rethrowInteractionError(error);
	}
});

export const workInteractionsContractRouter = interactionsOs.router({
	outbound: outboundRouter,
	refreshDecisionSources: refreshDecisionSourcesProcedure,
	cardHistory: cardHistoryProcedure,
	listCardVersions: listCardVersionsProcedure,
	rememberCardStyle: rememberCardStyleProcedure,
	reviewCardStyleRule: reviewCardStyleRuleProcedure,
	reviseCard: reviseCardProcedure,
	requestCardChanges: requestCardChangesProcedure,
	snooze: snoozeProcedure,
	dismissReminders: dismissRemindersProcedure,
	regenerateCard: regenerateCardProcedure,
	listDecidedForYou: listDecidedForYouProcedure,
	reopenDelegatedApproval: reopenDelegatedApprovalProcedure,
	create: createProcedure,
	review: writeOs.review.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		try {
			return requestOutput(
				await reviewWorkInteraction(context.db, {
					orgId,
					interactionId: input.requestId,
					expectedVersion: input.expectedRequestVersion,
					actor,
					action: input.action,
					note: input.note,
					responseId: input.responseId,
					evidenceId: input.evidenceId,
					now: new Date().toISOString(),
				}),
			);
		} catch (error) {
			rethrowInteractionError(error);
		}
	}),
	respond: respondProcedure,
	readOwnershipDelivery: readOs.readOwnershipDelivery.handler(
		async ({ input, context }) => {
			const orgId = requireOrgId(context);
			const actor = await verifiedActiveWorkActor(context, orgId);
			const row = await getWorkInteraction(context.db, {
				orgId,
				interactionId: input.requestId,
			});
			const route = row?.metadata.ownershipRoute;
			if (
				!row ||
				row.kind !== "coordination" ||
				row.targetType !== "user" ||
				!route ||
				typeof route !== "object" ||
				Array.isArray(route) ||
				route.recipientId !== row.targetId ||
				!(
					(actor.type === "user" && actor.id === row.targetId) ||
					(actor.type === "tedi" && actor.id === route.fromTediId) ||
					(actor.type === row.creatorType &&
						actor.id === row.creatorId &&
						(actor.type !== "external_agent" ||
							(actor.sessionId === row.creatorSessionId &&
								actor.externalSessionKey === row.creatorExternalSessionKey)))
				)
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Ownership delivery receipt not found",
				);
			const receipt = OwnershipDeliverySchema.safeParse({
				...route,
				requestId: row.id,
				workItemId: row.workItemId,
				version: row.version,
			});
			if (!receipt.success) {
				console.warn("Invalid ownership delivery receipt");
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Ownership delivery receipt not found",
				);
			}
			return receipt.data;
		},
	),
	routeOwnershipRequest: writeOs.routeOwnershipRequest.handler(
		async ({ input, context }) => {
			const orgId = requireOrgId(context);
			const actor = await verifiedActiveWorkActor(context, orgId);
			try {
				return requestOutput(
					await routeWorkOwnershipRequest(context.db, {
						orgId,
						actor,
						...input,
						now: new Date().toISOString(),
					}),
				);
			} catch (error) {
				rethrowInteractionError(error);
			}
		},
	),
	delegate: delegateProcedure,
	delegateToSteward: delegateToStewardProcedure,
	cancel: cancelProcedure,
	get: getProcedure,
	listInbox: listInboxProcedure,
	listCliInboxProjection: listCliInboxProjectionProcedure,
	listOutbox: listOutboxProcedure,
	listAudit: listAuditProcedure,
	listUndelivered: listUndeliveredProcedure,
	ackDelivery: ackDeliveryProcedure,
	recordDraftDelivery: recordDraftDeliveryProcedure,
});
