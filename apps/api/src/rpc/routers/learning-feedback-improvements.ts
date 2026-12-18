/** Learning improvement proposal, evaluation and human review procedures. */
import {
	summarizeLearningFeedback,
	validateLearningMeasurementPair,
} from "@tedix/db/queries/learning-measurements";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	getLearningAttributionsForEvents,
	getLearningImprovementProposal,
	getLearningInteractionsByIds,
	getLearningMeasurementsByIds,
	listLearningImprovementProposals,
	proposeLearningImprovement,
	updateLearningImprovementProposal,
} from "../../services/learning-feedback-persistence";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { authed } from "./learning-feedback-base";
import {
	canAccessLearningEvent,
	isHumanLearningReviewer,
	learningScopeCanNominateSubject,
	resolveAccessibleTediId,
	resolveLearningActor,
	withIdempotencyConflict,
} from "./learning-feedback-scope";

const NEGATIVE_PROPOSAL_EVENT_KINDS = new Set([
	"edited",
	"ignored",
	"rejected",
	"retried",
	"undone",
	"manually_replaced",
	"completed_elsewhere",
]);

export const proposeImprovement = authed.proposeImprovement
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const evidenceEventIds = [...new Set(input.evidenceEventIds)];
		if (evidenceEventIds.length < 3) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Improvement proposals require at least three distinct evidence events",
			);
		}
		const events = await getLearningInteractionsByIds(
			context.db,
			organizationId,
			evidenceEventIds,
		);
		if (events.length !== evidenceEventIds.length) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"One or more proposal evidence events were not found",
			);
		}
		const first = events[0]!;
		if (
			!first.issueKey ||
			events.some(
				(event) =>
					event.issueKey !== first.issueKey ||
					event.tediId !== first.tediId ||
					event.scopeKind !== first.scopeKind ||
					event.scopeId !== first.scopeId ||
					!NEGATIVE_PROPOSAL_EVENT_KINDS.has(event.eventKind),
			)
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Proposal evidence must be recurring negative events for one issue, tedi, and learning scope",
			);
		}
		if (context.tediId && first.tediId !== context.tediId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot propose an improvement from another tedi's evidence",
			);
		}
		const actor = resolveLearningActor(context);
		if (!canAccessLearningEvent(actor.actorId, first)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot propose from another actor's personal learning evidence",
			);
		}
		if (
			!learningScopeCanNominateSubject({
				scopeKind: first.scopeKind,
				scopeId: first.scopeId,
				tediId: first.tediId,
				subjectKind: input.subjectKind,
				subjectId: input.subjectId,
				actorType: actor.actorType,
				actorId: actor.actorId,
			})
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This learning scope cannot nominate the requested subject; use a matching workflow/tedi scope or a signed-in human organization scope",
			);
		}
		return withIdempotencyConflict(() =>
			proposeLearningImprovement(context.db, {
				organizationId,
				clientProposalId: input.clientProposalId,
				tediId: first.tediId,
				scopeKind: first.scopeKind,
				scopeId: first.scopeId,
				issueKey: first.issueKey!,
				subjectKind: input.subjectKind,
				subjectId: input.subjectId,
				recommendation: input.recommendation,
				evidenceEventIds,
				proposedByType: actor.actorType,
				proposedById: actor.actorId,
			}),
		);
	});

export const listImprovements = authed.listImprovements
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actor = resolveLearningActor(context);
		const tediId = await resolveAccessibleTediId(context, input.tediId);
		return {
			proposals: await listLearningImprovementProposals(context.db, {
				organizationId,
				tediId,
				issueKey: input.issueKey,
				status: input.status,
				personalScopeId: actor.actorId,
				limit: input.limit,
			}),
		};
	});

export const evaluateImprovement = authed.evaluateImprovement
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const proposal = await getLearningImprovementProposal(
			context.db,
			organizationId,
			input.proposalId,
		);
		if (!proposal) {
			throw createError(ErrorCodes.NOT_FOUND, "Learning proposal not found");
		}
		const actor = resolveLearningActor(context);
		if (!canAccessLearningEvent(actor.actorId, proposal)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot evaluate another actor's personal learning proposal",
			);
		}
		if (context.tediId && proposal.tediId !== context.tediId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot evaluate another tedi's learning proposal",
			);
		}
		if (
			proposal.status === "approved_for_handoff" ||
			proposal.status === "rejected"
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Reviewed learning proposals cannot be re-evaluated",
			);
		}
		const evidenceEvents = await getLearningInteractionsByIds(
			context.db,
			organizationId,
			proposal.evidenceEventIds,
		);
		const evidenceAttributions = await getLearningAttributionsForEvents(
			context.db,
			{
				organizationId,
				feedbackEventIds: proposal.evidenceEventIds,
				subjectKind: proposal.subjectKind,
				subjectId: proposal.subjectId,
			},
		);
		if (
			new Set(
				evidenceAttributions.map((candidate) => candidate.feedbackEventId),
			).size !== proposal.evidenceEventIds.length
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Every proposal evidence event must be attributed to the evaluated subject",
			);
		}
		const measurements = await getLearningMeasurementsByIds(
			context.db,
			organizationId,
			[input.baselineMeasurementId, input.followupMeasurementId],
		);
		const baseline = measurements.find(
			(measurement) => measurement.id === input.baselineMeasurementId,
		);
		const followup = measurements.find(
			(measurement) => measurement.id === input.followupMeasurementId,
		);
		if (!baseline || !followup) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Baseline or follow-up learning measurement not found",
			);
		}
		const normalizedBaseline = {
			...baseline,
			metadata:
				baseline.metadata === null ? null : toJsonRecord(baseline.metadata),
		};
		const normalizedFollowup = {
			...followup,
			metadata:
				followup.metadata === null ? null : toJsonRecord(followup.metadata),
		};
		const pair = validateLearningMeasurementPair({
			baseline: normalizedBaseline,
			followup: normalizedFollowup,
			allowedAttributionIds: new Set(
				evidenceAttributions.map((candidate) => candidate.id),
			),
		});
		if (!pair.valid) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				pair.reason ?? "Invalid measurement pair",
			);
		}
		const eventById = new Map(
			evidenceEvents.map((event) => [event.id, event] as const),
		);
		const summary = summarizeLearningFeedback({
			subjectKind: proposal.subjectKind,
			subjectId: proposal.subjectId,
			issueKey: proposal.issueKey,
			attributions: evidenceAttributions.map((candidate) => ({
				...candidate,
				metadata:
					candidate.metadata === null ? null : toJsonRecord(candidate.metadata),
				eventKind: eventById.get(candidate.feedbackEventId)!.eventKind,
				issueKey: proposal.issueKey,
			})),
			measurements: [normalizedBaseline, normalizedFollowup],
		});
		const readyForHumanReview = pair.improved;
		const updated = await updateLearningImprovementProposal(context.db, {
			organizationId,
			id: proposal.id,
			status: readyForHumanReview ? "ready_for_review" : "evaluating",
			fromStatuses: ["proposed", "evaluating"],
			expectedUpdatedAt: proposal.updatedAt,
			attributionId: baseline.attributionId,
			baselineMeasurementId: baseline.id,
			followupMeasurementId: followup.id,
			evaluationNote: input.evaluationNote ?? null,
		});
		if (!updated) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Learning proposal state changed during evaluation",
			);
		}
		return { proposal: updated, summary, readyForHumanReview };
	});

export const reviewImprovement = authed.reviewImprovement
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		if (!isHumanLearningReviewer(context)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A signed-in human operator must review learning improvements",
			);
		}
		const reviewerId = context.user?.sub;
		if (!reviewerId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Human reviewer identity missing",
			);
		}
		const organizationId = requireOrgId(context);
		const proposal = await getLearningImprovementProposal(
			context.db,
			organizationId,
			input.proposalId,
		);
		if (!proposal) {
			throw createError(ErrorCodes.NOT_FOUND, "Learning proposal not found");
		}
		if (!canAccessLearningEvent(reviewerId, proposal)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot review another actor's personal learning proposal",
			);
		}
		if (
			proposal.status === "approved_for_handoff" ||
			proposal.status === "rejected"
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Learning proposal was already reviewed",
			);
		}
		if (
			input.decision === "approve" &&
			proposal.status !== "ready_for_review"
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Approval requires measured improvement and certification evidence",
			);
		}
		const updated = await updateLearningImprovementProposal(context.db, {
			organizationId,
			id: proposal.id,
			status:
				input.decision === "approve" ? "approved_for_handoff" : "rejected",
			fromStatuses:
				input.decision === "approve"
					? ["ready_for_review"]
					: ["proposed", "evaluating", "ready_for_review"],
			expectedUpdatedAt: proposal.updatedAt,
			reviewReason: input.reason,
			reviewedById: reviewerId,
			reviewedAt: new Date().toISOString(),
		});
		if (!updated) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Learning proposal state changed during human review",
			);
		}
		return {
			proposal: updated,
			requiresDownstreamCertificationAndPromotion: input.decision === "approve",
		};
	});
