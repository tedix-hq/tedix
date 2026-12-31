import type * as z from "zod";
import type { CreateWorkInteractionInputSchema } from "@tedix/api-contract/schemas/work-interactions";
import { createWorkQuestionGroup } from "@tedix/db/queries/work-items/interaction-creation";
import type { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { refusedQuestionMessage } from "@tedix/db/queries/work-items/decision-source-request";
import { decisionSourcesReview } from "@tedix/db/queries/work-items/decision-sources";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import type { VerifiedActiveWorkActor } from "./work-items-principal";
import {
	queueInteractionPush,
	validateCreationTiming,
} from "./work-interaction-create-helpers";

export async function createSharedQuestion(
	context: BaseContext,
	{
		orgId,
		actor,
		input,
		work,
		ownerRequired,
	}: {
		orgId: string;
		actor: VerifiedActiveWorkActor;
		input: z.output<typeof CreateWorkInteractionInputSchema>;
		work: Awaited<ReturnType<typeof getWorkItemById>>;
		ownerRequired: boolean;
	},
) {
	const { questionGroup, workItemId, subject, prompt, reason } = input;
	if (!questionGroup || !workItemId || !reason)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A shared question needs a task and a reason.",
		);
	if (ownerRequired && actor.type !== "user")
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			"Ask the authorized person separately for a reserved decision.",
		);

	const now = new Date().toISOString();
	const { blockerAttentionRouting } =
		await import("../../services/blocker-attention-routing");
	const { deckCreateGate } = await import("../../services/deck-create-gate");
	const recipients = await Promise.all(
		[input.requestedFrom.id, ...questionGroup.additionalUserIds].map(
			async (userId, index) => {
				const requestedFrom = { type: "user" as const, id: userId };
				const route = await blockerAttentionRouting(
					context,
					orgId,
					actor,
					{ ...input, requestedFrom },
					work,
				);
				if (route)
					throw createError(
						ErrorCodes.UNPROCESSABLE_CONTENT,
						"This question must go through the named work or verification owner. Send it as an individual request.",
					);
				const gate =
					actor.type === "user"
						? null
						: await deckCreateGate(context, orgId, actor, {
								...input,
								recipientId: userId,
							});
				const { expiresAt } = validateCreationTiming(
					input,
					now,
					"user",
					gate?.expiresAt,
				);
				const id = index === 0 ? questionGroup.id : crypto.randomUUID();
				const metadata = {
					...(ownerRequired ? { protected: true } : {}),
					...(gate?.receipt ? { createGate: gate.receipt } : {}),
					...(actor.type === "external_agent"
						? {
								agentSession: actor.externalSessionKey,
								agentHarness: actor.externalSessionKey.split(":")[0]!,
							}
						: {}),
				};
				const sources = await decisionSourcesReview(context.db, orgId, {
					id,
					status: "open",
					kind: "question",
					workItemId,
					targetType: "user",
					targetId: userId,
					creatorType: actor.type,
					creatorId: actor.id,
					createdAt: now,
					subject,
					prompt,
					metadata,
				});
				if (!sources.current && !sources.reviewable)
					throw createError(
						ErrorCodes.UNPROCESSABLE_CONTENT,
						refusedQuestionMessage(sources.cause),
					);
				return { id, userId, expiresAt, metadata };
			},
		),
	);
	const { primary, inserted } = await createWorkQuestionGroup(context.db, {
		id: questionGroup.id,
		orgId,
		workItemId,
		creator: actor,
		subject,
		prompt,
		reason,
		dueAt: input.dueAt,
		expiresAt: input.expiresAt,
		now,
		recipients,
	});
	if (inserted.length) {
		const { queueCardFaceWrite } =
			await import("../../services/card-face-writer");
		const { queueDeckCuration } =
			await import("../../services/deck-curation-trigger");
		for (const request of inserted) {
			queueCardFaceWrite(context, request);
			queueInteractionPush(context, request);
			await queueDeckCuration(context, request, actor);
		}
	}
	return primary;
}
