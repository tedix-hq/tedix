/** Learning signal recording, attribution, measurement and summary procedures. */
import { recordLearningInteractionsBatch } from "@tedix/db/queries/learning-interactions";
import { analyzeRecurringLearningIssues } from "@tedix/db/queries/learning-feedback";
import { getLearningFeedbackSummary } from "@tedix/db/queries/learning-measurements";
import {
	attributeLearningFeedback,
	getLearningAttributionById,
	getLearningInteractionsByIds,
	listLearningInteractions,
	recordLearningInteraction,
	recordLearningMeasurement,
} from "../../services/learning-feedback-persistence";
import { requireOrgId } from "../org-scope";
import {
	AUTHZ,
	withAuthorization,
	userHoldsPermission,
} from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { authed } from "./learning-feedback-base";
import {
	canAccessLearningEvent,
	clientLearningMetadata,
	requireLearningPerson,
	resolveAccessibleTediId,
	resolveLearningActor,
	resolveLearningScope,
	withIdempotencyConflict,
} from "./learning-feedback-scope";

export const recordDeckRoutings = authed.recordDeckRoutings
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"A person may record routing telemetry only in their own personal scope",
			},
			"tedis:write",
		),
	)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actorId = requireLearningPerson(context);
		const occurredAt = new Date().toISOString();
		const rows = await Promise.all(
			input.routes.map(async (row) => {
				const digest = await crypto.subtle.digest(
					"SHA-256",
					new TextEncoder().encode(JSON.stringify([actorId, row.id])),
				);
				const hash = Array.from(new Uint8Array(digest), (byte) =>
					byte.toString(16).padStart(2, "0"),
				).join("");
				return {
					organizationId,
					actorType: "user" as const,
					actorId,
					clientEventId: `deck-routing:v2:${hash}`,
					scopeKind: "personal" as const,
					scopeId: actorId,
					surface: "decision_deck_routing",
					eventKind: "delivered" as const,
					issueKey: `deck:${row.classId}`,
					targetType: "deck_candidate",
					targetId: row.id,
					metadata: {
						destination: row.destination,
						routingReason: row.reason,
						policyVersion: row.policyVersion,
						decisionClass: row.classId,
						classId: row.classId,
					},
					occurredAt,
				};
			}),
		);
		// First routing wins, including when another browser already recorded this card.
		return recordLearningInteractionsBatch(context.db, rows);
	});

export const recordInteraction = authed.recordInteraction
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"A person may record their own personal signals; other scopes retain tedi update permission",
			},
			"tedis:write",
		),
	)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actor = resolveLearningActor(context);
		if (
			context.authType === "user" &&
			input.scope.kind !== "personal" &&
			!userHoldsPermission(context, "tedis:update")
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Shared learning requires tedi update permission",
			);
		const tediId = await resolveAccessibleTediId(context, input.tediId);
		const scopeId = resolveLearningScope({
			kind: input.scope.kind,
			requestedId: input.scope.id,
			organizationId,
			actorId: actor.actorId,
			tediId,
		});
		return withIdempotencyConflict(() =>
			recordLearningInteraction(context.db, {
				organizationId,
				...actor,
				tediId,
				clientEventId: input.clientEventId,
				signalClass: input.signalClass,
				eventKind: input.eventKind,
				scopeKind: input.scope.kind,
				scopeId,
				issueKey: input.issueKey,
				surface: input.surface,
				targetType: input.targetType,
				targetId: input.targetId,
				threadId: input.threadId,
				runId: input.runId,
				metadata: clientLearningMetadata(input.metadata),
				occurredAt: input.occurredAt ?? new Date().toISOString(),
			}),
		);
	});

export const listInteractions = authed.listInteractions
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actor = resolveLearningActor(context);
		const tediId = await resolveAccessibleTediId(context, input.tediId);
		const events = await listLearningInteractions(context.db, {
			organizationId,
			tediId,
			personalScopeId: actor.actorId,
			eventKind: input.eventKind,
			scopeKind: input.scopeKind,
			scopeId: input.scopeId,
			issueKey: input.issueKey,
			surfaces: input.surfaces,
			since: input.since,
			until: input.until,
			limit: input.limit,
		});
		return { events };
	});

export const attributeFeedback = authed.attributeFeedback
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actor = resolveLearningActor(context);
		const events = await getLearningInteractionsByIds(
			context.db,
			organizationId,
			input.feedbackEventIds,
		);
		if (events.length !== new Set(input.feedbackEventIds).size) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"One or more learning feedback events were not found",
			);
		}
		if (events.some((event) => !canAccessLearningEvent(actor.actorId, event))) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot attribute another actor's personal learning feedback",
			);
		}
		if (
			context.tediId &&
			events.some((event) => event.tediId !== context.tediId)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot attribute feedback recorded for another tedi",
			);
		}
		return withIdempotencyConflict(() =>
			attributeLearningFeedback(context.db, {
				organizationId,
				clientAttributionId: input.clientAttributionId,
				feedbackEventIds: [...new Set(input.feedbackEventIds)],
				subjectKind: input.subjectKind,
				subjectId: input.subjectId,
				changeKind: input.changeKind,
				rationale: input.rationale,
				evidenceRefs: input.evidenceRefs,
				metadata: clientLearningMetadata(input.metadata),
				occurredAt: input.occurredAt ?? new Date().toISOString(),
			}),
		);
	});

export const recordMeasurement = authed.recordMeasurement
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actor = resolveLearningActor(context);
		const attribution = await getLearningAttributionById(
			context.db,
			organizationId,
			input.attributionId,
		);
		if (!attribution) {
			throw createError(ErrorCodes.NOT_FOUND, "Learning attribution not found");
		}
		const [event] = await getLearningInteractionsByIds(
			context.db,
			organizationId,
			[attribution.feedbackEventId],
		);
		if (!event || !canAccessLearningEvent(actor.actorId, event)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot measure another actor's personal learning feedback",
			);
		}
		if (context.tediId && event.tediId !== context.tediId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot measure feedback recorded for another tedi",
			);
		}
		return withIdempotencyConflict(() =>
			recordLearningMeasurement(context.db, {
				organizationId,
				clientMeasurementId: input.clientMeasurementId,
				attributionId: input.attributionId,
				windowKind: input.windowKind,
				windowStart: input.windowStart,
				windowEnd: input.windowEnd,
				opportunityCount: input.opportunityCount,
				recurrenceCount: input.recurrenceCount,
				successCount: input.successCount,
				metadata: clientLearningMetadata(input.metadata),
			}),
		);
	});

export const getSummary = authed.getSummary
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const actor = resolveLearningActor(context);
		return getLearningFeedbackSummary(context.db, {
			organizationId: requireOrgId(context),
			tediId: context.tediId,
			personalScopeId: actor.actorId,
			subjectKind: input.subjectKind,
			subjectId: input.subjectId,
			issueKey: input.issueKey,
		});
	});

export const analyzeRecurringIssues = authed.analyzeRecurringIssues
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actor = resolveLearningActor(context);
		const tediId = await resolveAccessibleTediId(context, input.tediId);
		return {
			minimumOccurrences: input.minimumOccurrences,
			issues: await analyzeRecurringLearningIssues(context.db, {
				organizationId,
				tediId,
				scopeKind: input.scopeKind,
				scopeId: input.scopeId,
				since: input.since,
				until: input.until,
				personalScopeId: actor.actorId,
				minimumOccurrences: input.minimumOccurrences,
				limit: input.limit,
			}),
		};
	});
