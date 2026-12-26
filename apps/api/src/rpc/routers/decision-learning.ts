import { getLatestReplyDraft } from "@tedix/db/queries/work-items/reply-draft-reads";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { decisionCaptureLearningSignal } from "../../services/decision-learning-signal";
import {
	observedLearningActor,
	recordObservedLearningInteraction,
} from "../../services/learning-interaction-recorder";
import { startIncrementalLessons } from "../../services/lesson-incremental-dispatch";
import type { BaseContext } from "../orpc";
import type { InteractionRow, ResponseRow } from "./work-interactions-shared";

/**
 * A decision-capture answer that has been stored feeds the learning ledger:
 * the user's decision, and their verdict on any tedi draft it cites.
 * Fail-soft: the answer is already durable and must not report failure here.
 */
export async function recordDecisionLearning(
	context: BaseContext,
	orgId: string,
	request: InteractionRow,
	response: ResponseRow,
	/** The person gave this answer in Tedix OS themselves. */
	answeredInTedixOs: boolean,
): Promise<void> {
	try {
		const draft =
			typeof response.metadata?.draftId === "string"
				? await getLatestReplyDraft(context.db, {
						orgId,
						interactionId: request.id,
					})
				: null;
		const signal = decisionCaptureLearningSignal({
			organizationId: orgId,
			request,
			response,
			draft,
		});
		if (!signal) return;
		if (!request.projectId && request.workItemId) {
			const { getWorkItemById } =
				await import("@tedix/db/queries/work-items/work-item-reads");
			const work = await getWorkItemById(
				context.db,
				request.workItemId,
				orgId,
			).catch((error: unknown) => {
				console.warn("[learning-feed] Work project enrichment unavailable", {
					workItemId: request.workItemId,
					exception: safeExceptionTopology(error),
				});
				return null;
			});
			if (work?.projectId) {
				const decisionContext = signal.metadata?.decisionContext;
				signal.metadata = {
					...signal.metadata,
					projectId: work.projectId,
					...(decisionContext &&
					typeof decisionContext === "object" &&
					!Array.isArray(decisionContext)
						? {
								decisionContext: {
									...decisionContext,
									projectId: work.projectId,
								},
							}
						: {}),
				};
			}
		}
		await recordObservedLearningInteraction(context, {
			...signal,
			answeredInTedixOs,
		});
		// The person's lessons learn the decision now, not at night.
		const actor = observedLearningActor(context);
		if (actor.actorType === "user" && actor.actorId)
			await startIncrementalLessons(context.env, orgId, actor.actorId);
	} catch (error) {
		console.warn("[learning-feed] decision-capture signal skipped", {
			interactionId: request.id,
			exception: safeExceptionTopology(error),
		});
	}
}
