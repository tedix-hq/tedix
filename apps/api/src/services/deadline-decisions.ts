import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { decisionCardFallbackTitle } from "@tedix/api-contract/utils/decision-card-copy";
import type { DbQueryClient } from "@tedix/db/query-client";
import { buildDeadlineDecisionCandidates } from "@tedix/db/queries/work-items/deadline-decisions";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interaction-creation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { sha256Hex } from "@tedix/worker-kit/crypto";

/**
 * One owner-addressed decision per Work deadline, including resolved decisions.
 * A task the owner does themselves gets a due notice in their Inbox instead: an
 * open question on it would make it read as stuck.
 */
export async function materializeDeadlineDecisions(
	db: DbQueryClient,
	owner: { orgId: string; userId: string; projectId?: string },
	now = new Date(),
) {
	let created = 0;
	const candidates = await buildDeadlineDecisionCandidates(db, owner, now);
	for (const work of candidates) {
		const { deadline, dueAt } = work;
		const hex = await sha256Hex(
			`deadline:${owner.orgId}:${owner.userId}:${work.id}:${deadline}`,
		);
		const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
		const deadlineKey = `${work.id}:${deadline}`;
		if (
			await getWorkInteraction(db, {
				orgId: owner.orgId,
				interactionId: id,
			})
		)
			continue;
		const supplied = DecisionEnvelopeSchema.safeParse(work.deadlineDecision);
		// The task's own name is the card title: "Review <name cut mid-word>?"
		// read as a different question than the task asks.
		const title = decisionCardFallbackTitle(work.title);
		const decision = supplied.success
			? { ...supplied.data, classId: "deadline.owner" }
			: DecisionEnvelopeSchema.parse({
					version: 1,
					kind: "decision",
					classId: "deadline.owner",
					proposal: title,
					whyNow: `You own this task, due ${deadline}.`,
					recommendation: `Your response is needed before ${deadline}.`,
					preview: {
						body: "Saves your response on this task. You carry out any outside action yourself.",
					},
					reversibility: "two_way",
					protectedEffects: [],
					blastRadius: "Your task",
					confidence: null,
					costOfWaiting:
						"The task passes its deadline with no response from its owner.",
					reasoning: work.description ?? work.title,
					options: [
						{
							id: "reviewed",
							label: "Reviewed",
							intent: "approve",
							consequence: "Records your review; no outside action is taken.",
							cost: "None",
						},
						{
							id: "later",
							label: "Later",
							intent: "later",
							consequence: "Keeps the review open.",
							cost: "Less time before the deadline",
						},
					],
				});
		try {
			await createWorkInteraction(db, {
				id,
				orgId: owner.orgId,
				workItemId: work.id,
				kind: "question",
				subject: decision.proposal,
				prompt: `${decision.reasoning}\n\nOpen task: /work/items/${work.id}`,
				creator: { type: "system", id: "tedix" },
				targetType: "user",
				targetId: owner.userId,
				dueAt,
				metadata: {
					source: "deadline-decisions",
					deadlineKey,
					reason: decision.whyNow,
					decisionDeck: decision,
				},
				now: now.toISOString(),
			});
			created++;
		} catch (error) {
			if (
				!(await getWorkInteraction(db, {
					orgId: owner.orgId,
					interactionId: id,
				}))
			)
				throw error;
		}
	}
	return { created, scanned: candidates.length, hasMore: false };
}
