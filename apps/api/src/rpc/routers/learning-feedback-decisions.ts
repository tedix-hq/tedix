/** Decision instrumentation, decision learning and card context procedures. */
import { isLocalDemoProject } from "@tedix/auth/local-demo";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import {
	getDecisionLearningConfig,
	setDecisionLearningConfig,
} from "@tedix/db/queries/decision-learning-config";
import { listCorrectedAgentLessons } from "@tedix/db/queries/memory-graph/learning-feed-lessons";
import {
	recordDecisionExposure,
	readDecisionInstrumentation,
	readDecisionCalibration,
} from "../../services/decision-instrumentation";
import { readDecisionLearning } from "../../services/decision-learning";
import {
	getLearningInteractionsByIds,
	recordLearningInteraction,
} from "../../services/learning-feedback-persistence";
import { organizationMemoryWriter } from "../../services/organization-memory-binding";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { requireOrgId } from "../org-scope";
import {
	AUTHZ,
	withAuthorization,
	userHoldsPermission,
} from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { authed } from "./learning-feedback-base";
import {
	requireLearningPerson,
	resolveLearningActor,
	withIdempotencyConflict,
} from "./learning-feedback-scope";

export const recordExposure = authed.recordExposure
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The person may report only their own recipient-fenced Decisions exposures",
			},
			"tedis:write",
		),
	)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actorId = requireLearningPerson(context);
		if (
			context.env.ENVIRONMENT === "development" &&
			isLocalDemoProject(context.env.DESCOPE_PROJECT_ID)
		)
			return { id: null };
		try {
			return await recordDecisionExposure(context.db, {
				organizationId,
				actorId,
				mayReadApprovals: userHoldsPermission(context, "tedis:read"),
				input,
			});
		} catch (error) {
			if (
				error instanceof Error &&
				[
					"Invalid candidate inventory",
					"Decision source is unavailable to this person",
				].includes(error.message)
			)
				throw createError(ErrorCodes.BAD_REQUEST, error.message);
			if (
				error instanceof Error &&
				[
					"Card changed before exposure was recorded",
					"Exposure id was already used for different context",
				].includes(error.message)
			)
				throw createError(ErrorCodes.CONFLICT, error.message);
			throw error;
		}
	});
export const getCalibration = authed.getCalibration
	.use(AUTHZ.tedisRead)
	.handler(({ input, context }) =>
		readDecisionCalibration(context.db, {
			organizationId: requireOrgId(context),
			actorId: requireLearningPerson(context),
			classId: input.classId,
		}),
	);
export const getInstrumentation = authed.getInstrumentation
	.use(AUTHZ.tedisRead)
	.handler(({ input, context }) =>
		readDecisionInstrumentation(context.db, {
			organizationId: requireOrgId(context),
			actorId: requireLearningPerson(context),
			cardId: input.cardId,
			limit: input.limit,
		}),
	);

export const model = authed.model
	.use(AUTHZ.tedisRead)
	.handler(({ context }) =>
		readDecisionLearning(
			context.db,
			requireOrgId(context),
			resolveLearningActor(context).actorId,
		),
	);
export const configure = authed.configure
	.use(withAuthorization("settings:manage", "mcp:settings.write"))
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const before = await getDecisionLearningConfig(context.db, organizationId);
		const after = await setDecisionLearningConfig(
			context.db,
			organizationId,
			input,
		);
		const { actorId, actorType, actorMetadata } = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId,
			actorId,
			actorType,
			action: "organization.decision_learning.configured",
			resourceType: "organization",
			resourceId: organizationId,
			metadata: { ...actorMetadata, before, after },
		});
		return after;
	});
export const correct = authed.correct
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the authenticated person may correct a personal signal they authored in this organization",
			},
			"tedis:write",
		),
	)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const actor = resolveLearningActor(context);
		if (actor.actorType !== "user" || !actor.actorId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a person can correct their own learning",
			);
		const [event] = await getLearningInteractionsByIds(
			context.db,
			organizationId,
			[input.eventId],
		);
		if (
			!event ||
			event.scopeKind !== "personal" ||
			event.scopeId !== actor.actorId ||
			event.actorId !== actor.actorId ||
			event.metadata?.learningCorrection === true
		)
			throw createError(ErrorCodes.NOT_FOUND, "Learning signal not found");
		const recorded = await withIdempotencyConflict(() =>
			recordLearningInteraction(context.db, {
				organizationId,
				...actor,
				clientEventId: input.clientEventId,
				eventKind: "undone",
				scopeKind: "personal",
				scopeId: actor.actorId!,
				surface: "decision_learning",
				targetType: "learning_event",
				targetId: event.id,
				metadata: { learningCorrection: true, correctsEventId: event.id },
				occurredAt: new Date().toISOString(),
			}),
		);
		const lessons = await listCorrectedAgentLessons(
			context.db,
			{ organizationId },
			actor.actorId,
			event.id,
		);
		const memory = organizationMemoryWriter(
			context,
			"learning_feedback_correct",
		);
		const now = new Date().toISOString();
		for (const lesson of lessons) {
			await memory.update(lesson, { archivedAt: now, validTo: now }, "archive");
		}
		return recorded;
	});

export const cardContextPrompt = authed.cardContextPrompt
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"A person may report a visible, recipient-fenced card; sampling is personal and cannot grant approval",
			},
			"tedis:write",
		),
	)
	.handler(async ({ input, context }): Promise<{ ask: boolean }> => {
		requireLearningPerson(context);
		const { loadDeckProjection } =
			await import("../../services/attention-projection");
		const { sampleCardContext } =
			await import("../../services/card-context-feedback");
		const projection = await loadDeckProjection(context, input);
		const card = projection.cards.find((card) => card.id === input.cardId);
		const copy = DecisionCardPresentationSchema.safeParse(
			card?.interaction?.request.metadata.cardPresentation,
		).data;
		return {
			ask:
				card &&
				copy?.version === 2 &&
				copy.sourceFingerprint === input.sourceFingerprint
					? await sampleCardContext(
							context,
							card,
							projection.model.config.enabled,
						)
					: false,
		};
	});

export const cardContext = authed.cardContext
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only the person who received a sampled context question may answer it; the server derives the card class and personal learning scope",
			},
			"tedis:write",
		),
	)
	.handler(async ({ input, context }) => {
		const actorId = requireLearningPerson(context);
		const { recordCardContext } =
			await import("../../services/card-context-feedback");
		return recordCardContext(context, actorId, input);
	});
