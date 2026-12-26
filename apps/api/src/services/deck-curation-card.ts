import type * as z from "zod";
import type { DeckCurationStateSchema } from "@tedix/api-contract/schemas/deck-curation";
import type { DecisionCardPresentation } from "@tedix/api-contract/schemas/decision-card-presentation";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { WorkProposalMetadataSchema } from "@tedix/api-contract/schemas/work-proposals";
import { currentDeckCuration } from "@tedix/api-contract/utils/deck-curator";
import { humanReservedActionClasses } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { listDecisionCardPresentations } from "@tedix/db/queries/work-items/card-presentation";
import { listCardRevisions } from "@tedix/db/queries/work-items/card-revisions";
import type { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import { bindCardPresentationSource } from "./card-presentation-source";
import { saveCardRevision } from "./card-revision-write";
import { cardOriginalBody } from "./card-revisions";

type Request = NonNullable<Awaited<ReturnType<typeof getWorkInteraction>>>;

/** Cards whose protected effect or policy keeps them with the human owner. */
export function criticalDeckRequest(request: Request) {
	const m = request.metadata;
	const d = DecisionEnvelopeSchema.safeParse(m.decisionDeck);
	return (
		request.kind === "handoff" ||
		m.protected === true ||
		m.schema === "tedix.outbound.v1" ||
		m.approvalOperation !== undefined ||
		Boolean(m.localImport) ||
		["high", "critical"].includes(String(m.riskLevel)) ||
		(m.protectedEffects !== undefined &&
			(!Array.isArray(m.protectedEffects) || m.protectedEffects.length > 0)) ||
		(m.decisionDeck !== undefined &&
			(!d.success || d.data.protectedEffects.length > 0)) ||
		humanReservedActionClasses(`${request.subject}\n${request.prompt}`).length >
			0
	);
}

/** Appends one immutable revision carrying the curation state; cancelling never answers the card. */
export async function appendCuration(
	context: Pick<BaseContext, "db">,
	{
		orgId,
		actor,
		request,
		expectedRevision,
		body,
		state,
		skipRevisedSince,
		presentation,
		unanswered,
		alongside,
	}: {
		orgId: string;
		actor: { type: string; id: string; sessionId?: string };
		request: Request;
		expectedRevision: number;
		body: string;
		state: z.infer<typeof DeckCurationStateSchema>;
		skipRevisedSince?: string;
		presentation?: DecisionCardPresentation;
		/** Refuse when anyone has responded to the request meanwhile. */
		unanswered?: boolean;
		alongside?: Parameters<typeof saveCardRevision>[1]["alongside"];
	},
) {
	let history = await listCardRevisions(context.db, orgId, request.id);
	if (skipRevisedSince && history.some((r) => r.createdAt >= skipRevisedSince))
		throw createError(
			ErrorCodes.CONFLICT,
			"Card was recently revised; skip it",
		);
	if (!history.length) {
		const initial = await saveCardRevision(context.db, {
			orgId,
			requestId: request.id,
			expectedVersion: request.version,
			expectedRevision: 0,
			body: cardOriginalBody(request),
			proposal:
				WorkProposalMetadataSchema.safeParse(request.metadata).data?.proposal ??
				null,
			cause: "initial",
			actorType: request.creatorType,
			actorId: request.creatorId,
		});
		if (!initial)
			throw createError(
				ErrorCodes.CONFLICT,
				"The card changed before its initial revision",
			);
		history = [initial];
	}
	const latest = history.at(-1)!;
	if (
		latest.revision !== expectedRevision &&
		!(expectedRevision === 0 && latest.revision === 1)
	)
		throw createError(ErrorCodes.CONFLICT, "Reload the latest card revision");
	const curation = {
		...state,
		revision: latest.revision + 1,
		draftBody:
			currentDeckCuration(request.metadata)?.draftBody ??
			cardOriginalBody(request),
	};
	const editedPresentation = presentation
		? await bindCardPresentationSource(presentation, {
				...request,
				version: request.version + 1,
			})
		: undefined;
	const previousFace = presentation
		? (
				await listDecisionCardPresentations(context.db, {
					orgId,
					personId: request.targetId,
					requests: [request],
				})
			)[0]?.presentation
		: undefined;
	const revision = await saveCardRevision(context.db, {
		orgId,
		requestId: request.id,
		expectedVersion: request.version,
		expectedRevision: latest.revision,
		body,
		proposal:
			WorkProposalMetadataSchema.safeParse(request.metadata).data?.proposal ??
			null,
		cause: "agent_rewrite",
		actorType: actor.type,
		actorId: actor.id,
		actorSessionId: actor.sessionId,
		instruction: JSON.stringify(curation),
		// Keep the draft snapshot tied to this curation revision; actorType identifies its editor.
		curation,
		unanswered,
		alongside,
		presentation: editedPresentation,
		summary: presentation
			? JSON.stringify({
					faceBefore: previousFace ?? request.metadata.cardPresentation ?? null,
					faceAfter: editedPresentation,
				})
			: undefined,
	});
	if (!revision)
		throw createError(ErrorCodes.CONFLICT, "The card changed during curation");
	return revision;
}
