import type * as z from "zod";
import {
	DeckCurationStateSchema,
	type CurateDeckCardInputSchema,
} from "@tedix/api-contract/schemas/deck-curation";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import { checkDecisionCardCopy } from "@tedix/api-contract/utils/decision-card-copy-validation";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import { cardOriginalBody } from "./card-revisions";
import { deckCurationEditAccess } from "./deck-curation-access";
import { appendCuration, criticalDeckRequest } from "./deck-curation-card";

export { appendCuration, criticalDeckRequest };
export { curationInbox, rankCurationInbox } from "./deck-curation-inbox";

export async function curateDeckCard(
	context: BaseContext,
	input: z.infer<typeof CurateDeckCardInputSchema>,
) {
	const { orgId, actor, recipient } = await deckCurationEditAccess(
		context,
		input,
	);
	const request = await getWorkInteraction(context.db, {
		orgId,
		interactionId: input.requestId,
	});
	if (
		!request ||
		request.targetType !== "user" ||
		request.targetId !== input.recipientId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Card is outside the delegated recipient inbox",
		);
	if (
		request.version !== input.expectedRequestVersion ||
		request.status !== "open"
	)
		throw createError(ErrorCodes.CONFLICT, "Reload the open card");
	if (
		(!recipient &&
			credentialCard(
				`${request.subject} ${request.prompt}`,
				request.metadata,
			)) ||
		request.metadata.schema === "tedix.outbound.v1"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Use the original credential or outbound review flow",
		);
	if (
		input.presentation &&
		(input.presentation.version !== 2 ||
			!("context" in input.presentation) ||
			!input.presentation.context ||
			checkDecisionCardCopy(input.presentation).length ||
			input.presentation.sourceFingerprint)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Supply checked face text without a generator fingerprint",
		);
	if (
		input.presentation &&
		(input.successorId || input.handleInternally || input.body !== undefined)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A face correction cannot also rewrite the source, handle or supersede a card",
		);
	if (input.body && input.body.split(/\s+/u).length > 60)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The curated story must contain at most 60 words",
		);
	if (input.handleInternally) {
		if (input.successorId || input.body)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Internal handling uses the stored action without rewriting it",
			);
		const { handleInternalDecision } =
			await import("./internal-decision-handling");
		return handleInternalDecision(context, request, input.expectedRevision);
	}
	if (input.successorId) {
		const successor = await getWorkInteraction(context.db, {
			orgId,
			interactionId: input.successorId,
		});
		if (criticalDeckRequest(request))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Critical policy cards cannot be superseded by curation",
			);
		if (
			!successor ||
			successor.id === request.id ||
			successor.status !== "open" ||
			successor.targetType !== "user" ||
			successor.targetId !== input.recipientId ||
			(successor.expiresAt && successor.expiresAt <= new Date().toISOString())
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Successor must be a different live card for the same recipient",
			);
	}
	const prior = DeckCurationStateSchema.safeParse(request.metadata.curation);
	const state = DeckCurationStateSchema.parse({
		schema: "tedix.deck-curation.v1",
		status: input.successorId ? "cancelled" : "open",
		successorId: input.successorId ?? null,
		penalty: prior.success ? prior.data.penalty : 0,
		reason: input.reason,
		evidenceRefs: input.evidenceRefs,
		model: prior.success ? prior.data.model : null,
		exampleIds: prior.success ? prior.data.exampleIds : [],
	});
	const body = input.body ?? cardOriginalBody(request);
	return appendCuration(context, {
		orgId,
		actor,
		request,
		expectedRevision: input.expectedRevision,
		body,
		state,
		skipRevisedSince: input.skipRevisedSince,
		presentation: input.presentation,
	});
}
