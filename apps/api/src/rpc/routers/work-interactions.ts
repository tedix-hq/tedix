import { answersAsTarget } from "@tedix/db/queries/work-items/approval-actors";
import { requestCoverFor } from "@tedix/db/queries/work-items/away-cover";
import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { OwnershipDeliverySchema } from "@tedix/api-contract/schemas/work-interactions";
import { outboundRouter } from "./work-outbound";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { hasAuthoritativeExternalWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { cancelWorkInteraction } from "@tedix/db/queries/work-items/interaction-transitions";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { tryWithdrawOutdatedQuestions } from "@tedix/db/queries/work-items/outdated-questions";
import { markLeadQuestionsRead } from "@tedix/db/queries/work-items/unread-lead-questions";
import { routeWorkOwnershipRequest } from "@tedix/db/queries/work-items/route-ownership-request";
import { reviewWorkInteraction } from "@tedix/db/queries/work-items/interaction-reviews";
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
} from "./work-interactions-shared";
import { readWorkInteractionDetail } from "./work-interactions-detail";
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

export const getProcedure = readOs.get.handler(async ({ input, context }) => {
	const orgId = requireOrgId(context);
	try {
		const read = () =>
			getWorkInteraction(context.db, {
				orgId,
				interactionId: input.requestId,
			});
		let request = await read();
		if (!request)
			throw createError(ErrorCodes.NOT_FOUND, "Work interaction not found");
		const actor = await verifiedActiveWorkActor(
			context,
			orgId,
			"Reading a Work request",
		);
		if (
			request.status === "open" &&
			request.creatorType === actor.type &&
			request.creatorId === actor.id &&
			(await tryWithdrawOutdatedQuestions(context.db, {
				orgId,
				creator: actor,
				interactionId: request.id,
			}))
		)
			request = (await read()) ?? request;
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
		const cover = await requestCoverFor(
			context.db,
			orgId,
			request,
			actor,
			new Date().toISOString(),
		);
		const detail = await readWorkInteractionDetail(context, {
			orgId,
			request,
			actor,
			cover,
			isTarget,
			isCreator,
			canReadAsExecutor,
			responseLimit: input.responseLimit,
			responseCursor: input.responseCursor,
		});
		if (
			actor.type === "external_agent" &&
			isTarget &&
			request.status === "open"
		)
			await markLeadQuestionsRead(context.db, orgId, actor.id, [request.id]);
		return detail;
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
