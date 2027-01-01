import { NativeProviderApprovalMetadataSchema } from "@tedix/api-contract/schemas/work-attempt-steps";
import type { RespondToWorkInteractionInputSchema } from "@tedix/api-contract/schemas/work-interactions";
import { WorkProposalMetadataSchema } from "@tedix/api-contract/schemas/work-proposals";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { answersAsTarget } from "@tedix/db/queries/work-items/approval-actors";
import { answersAsCover } from "@tedix/db/queries/work-items/away-cover";
import { isWorkAttemptCurrentAndLive } from "@tedix/db/queries/work-items/attempt-liveness";
import {
	latestCardChangeRequest,
	listCardRevisions,
} from "@tedix/db/queries/work-items/card-revisions";
import {
	decisionSourcesReview,
	DECISION_SOURCE_CHANGED,
} from "@tedix/db/queries/work-items/decision-sources";
import { claimDelegatedApproval } from "@tedix/db/queries/work-items/delegated-approvals";
import { expireWorkInteraction } from "@tedix/db/queries/work-items/interaction-expiry";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import type * as z from "zod";
import { publishMcpInteractionResponse } from "../../lib/mcp-subscription-events";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import {
	recheckDecisionAction,
	staleDecisionError,
} from "../../services/decision-action-recheck";
import {
	type BaseContext,
	createError,
	createReasonedError,
	ErrorCodes,
} from "../orpc";
import { recordDecisionLearning } from "./decision-learning";
import type { InteractionRow, ResponseRow } from "./work-interactions-shared";
import type { VerifiedActiveWorkActor } from "./work-items-principal";
import { materializeWorkProposal } from "./work-proposal-materialize";

type ResponseInput = z.infer<typeof RespondToWorkInteractionInputSchema>;

export async function validateInteractionResolution(
	db: BaseContext["db"],
	{
		orgId,
		input,
		actor,
		responder,
	}: {
		orgId: string;
		input: ResponseInput;
		actor: VerifiedActiveWorkActor;
		responder: VerifiedActiveWorkActor;
	},
) {
	let expectedVersion = input.expectedRequestVersion;
	if (!input.resolvesRequest) return { request: null, expectedVersion };

	let request = await getWorkInteraction(db, {
		orgId,
		interactionId: input.requestId,
	});
	if (
		request &&
		responder.type !== "user" &&
		(request.targetType === "user" || request.metadata.delegatedApproval) &&
		(await getOrganizationById(db, orgId))?.metadata?.delegatedApprovals
			?.enabled === true
	) {
		const claimed = await claimDelegatedApproval(db, {
			request,
			actor,
			expectedVersion,
			now: new Date().toISOString(),
			cardAction:
				typeof input.metadata?.cardAction === "string"
					? input.metadata.cardAction
					: "",
		});
		if (!claimed)
			throw createReasonedError(
				ErrorCodes.FORBIDDEN,
				"card_requires_owner",
				"This card requires its owner; no eligible standing delegation applies",
			);
		request = claimed.request;
		expectedVersion = request.version;
	}
	if (
		request?.status === "open" &&
		request.metadata.nativeProviderApproval !== undefined
	) {
		const now = new Date().toISOString();
		const parsed = NativeProviderApprovalMetadataSchema.safeParse(
			request.metadata.nativeProviderApproval,
		);
		const approval = parsed.success ? parsed.data : null;
		const active =
			approval &&
			request.workItemId === approval.workItemId &&
			approval.expiresAt > now &&
			(await isWorkAttemptCurrentAndLive(db, {
				orgId,
				workItemId: approval.workItemId,
				attemptId: approval.attemptId,
				at: now,
			}));
		if (!active) {
			const interactionId = request.id;
			await expireWorkInteraction(db, {
				orgId,
				interactionId,
				expectedVersion: request.version,
				now,
			}).catch((error: unknown) => {
				console.warn("[work-interaction] dead approval expiry failed", {
					interactionId,
					exception: safeExceptionTopology(error),
				});
			});
			throw createError(
				ErrorCodes.CONFLICT,
				"This approval belonged to an Attempt that is no longer active.",
			);
		}
	}
	if (
		request &&
		((await answersAsTarget(db, orgId, request, responder)) ||
			(await answersAsCover(
				db,
				orgId,
				request,
				responder,
				new Date().toISOString(),
			)))
	) {
		if (request.status === "open") {
			const changed = await recheckDecisionAction(
				db,
				request,
				undefined,
				input.reviewedChangesThrough,
			);
			if (changed) throw staleDecisionError(changed);
		}
		const sources = await decisionSourcesReview(db, orgId, request, {
			reviewedThrough: input.reviewedChangesThrough,
		});
		if (!sources.current)
			throw sources.reviewable
				? staleDecisionError({
						change: DECISION_SOURCE_CHANGED,
						reviewableThrough: sources.reviewable.through,
						note: sources.reviewable.note,
					})
				: createError(ErrorCodes.CONFLICT, DECISION_SOURCE_CHANGED);
	}
	const change = await latestCardChangeRequest(db, orgId, input.requestId);
	if (change) {
		const revisions = await listCardRevisions(db, orgId, input.requestId);
		if (!revisions.some((revision) => revision.responseId === change.id))
			throw createError(
				ErrorCodes.CONFLICT,
				"Your agent is revising this card. Review the new version before deciding.",
			);
	}
	return { request, expectedVersion };
}

export async function acceptInteractionHandoff(
	context: BaseContext,
	{
		startContext,
		orgId,
		request,
		responder,
		expectedVersion,
		body,
		metadata,
	}: {
		startContext: BaseContext;
		orgId: string;
		request: InteractionRow | null;
		responder: VerifiedActiveWorkActor;
		expectedVersion: number;
		body: ResponseInput["body"];
		metadata: ResponseInput["metadata"];
	},
) {
	if (
		request?.status !== "open" ||
		request.kind !== "handoff" ||
		request.targetType !== "user" ||
		responder.type !== "user" ||
		request.targetId !== responder.id ||
		request.version !== expectedVersion ||
		(request.expiresAt && request.expiresAt <= new Date().toISOString())
	)
		return { body, metadata };

	const parsed = WorkProposalMetadataSchema.safeParse(request.metadata);
	if (!parsed.success) return { body, metadata };

	const { proposal } = parsed.data;
	const workItemIds = await materializeWorkProposal(context, orgId, proposal);
	const start = proposal.start;
	if (!start || !workItemIds[0])
		return { body, metadata: { ...metadata, workItemIds } };

	const { startAcceptedProposal } = await import("./work-items/proposal-start");
	const started = await startAcceptedProposal(startContext, {
		orgId,
		workItemId: workItemIds[0],
		start,
		responder,
	});
	return {
		body: `${body}\n\n${started.summary} ${started.link}`.slice(0, 20_000),
		metadata: { ...metadata, workItemIds, started },
	};
}

export async function deliverInteractionResponse(
	context: BaseContext,
	{
		startContext,
		orgId,
		request,
		response,
		responder,
		answeredInTedixOs,
	}: {
		startContext: BaseContext;
		orgId: string;
		request: InteractionRow;
		response: ResponseRow;
		responder: VerifiedActiveWorkActor;
		answeredInTedixOs: boolean;
	},
) {
	if (response.responseKind !== "coordination_update") {
		await publishMcpInteractionResponse(context.env, {
			organizationId: orgId,
			requestId: request.id,
			responseId: response.id,
			respondedAt: response.respondedAt,
		});
	}
	await recordDecisionLearning(
		context,
		orgId,
		request,
		response,
		answeredInTedixOs,
	);
	if (
		response.resolvesRequest &&
		responder.type === "user" &&
		!response.metadata.corrects
	) {
		const { recordDecisionAnswerOnBoard } =
			await import("../../services/decision-answer-board");
		await recordDecisionAnswerOnBoard(startContext, {
			orgId,
			request,
			answer: {
				kind: "answer",
				responseId: response.id,
				responseKind: response.responseKind,
				body: response.body,
				choice:
					typeof response.metadata.decisionChoice === "string"
						? response.metadata.decisionChoice
						: undefined,
				instruction:
					typeof response.metadata.feedbackText === "string"
						? response.metadata.feedbackText
						: undefined,
				at: response.respondedAt,
			},
		});
	}
}
