import { DeckCurationStateSchema } from "@tedix/api-contract/schemas/deck-curation";
import type { SweepAction } from "@tedix/api-contract/utils/deck-pipeline";
import { announceCommittedWorkItemChange } from "@tedix/db/core-store/work-change";
import type { DbClient } from "@tedix/db/client";
import { sweptQuestionNotice } from "@tedix/db/queries/work-items/decision-source-retirement";
import { listWorkInteractionResponses } from "@tedix/db/queries/work-items/interaction-response-reads";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { cardOriginalBody } from "../services/card-revisions";
import { appendCuration } from "../services/deck-curation";

const SWEEP_ACTOR = { type: "system", id: "deck-pipeline" } as const;

/**
 * Retire through the same immutable curation revision the retire verb writes:
 * one batch cancels the request and records why. A request someone already
 * responded to stays open, also when the response lands mid-retirement. The same
 * batch notes a withdrawn question on its Work and schedules its asker's wake.
 */
export async function applyRetirement(
	db: DbClient,
	orgId: string,
	action: SweepAction,
) {
	const request = await getWorkInteraction(db, {
		orgId,
		interactionId: action.cardId,
	});
	if (!request || request.status !== "open") return false;
	if (
		(
			await listWorkInteractionResponses(db, {
				orgId,
				interactionId: request.id,
				limit: 1,
			})
		).length
	)
		return false;
	const prior = DeckCurationStateSchema.safeParse(request.metadata.curation);
	await appendCuration(
		{ db },
		{
			orgId,
			actor: SWEEP_ACTOR,
			request,
			expectedRevision: Number(request.metadata.cardRevision ?? 0),
			body: cardOriginalBody(request),
			unanswered: true,
			alongside: (revised) =>
				sweptQuestionNotice(db, {
					request,
					reason: action.note,
					cause: action.reason,
					now: new Date().toISOString(),
					revised,
				}),
			state: DeckCurationStateSchema.parse({
				schema: "tedix.deck-curation.v1",
				status: "cancelled",
				successorId: action.successorId ?? null,
				penalty: prior.success ? prior.data.penalty : 0,
				reason: action.note,
				evidenceRefs: action.evidenceRefs,
				model: prior.success ? prior.data.model : null,
				exampleIds: prior.success ? prior.data.exampleIds : [],
				retirement: {
					reason: action.reason,
					workItemId: action.workItemId ?? null,
				},
				...(prior.success && prior.data.shadow
					? { shadow: prior.data.shadow }
					: {}),
			}),
		},
	);
	if (request.workItemId)
		announceCommittedWorkItemChange(orgId, request.workItemId);
	return true;
}
