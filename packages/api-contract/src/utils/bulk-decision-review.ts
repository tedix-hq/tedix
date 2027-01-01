import type { DeckRetirementReason } from "../schemas/deck-curation";
import {
	DecisionEnvelopeSchema,
	decisionNeedsPerson,
} from "../schemas/os-decision-deck";
import { credentialCard } from "./card-secrets";
import { humanReservedActionClasses } from "./delegation-autonomy-policy";

export function isBulkReviewReason(reason: DeckRetirementReason) {
	return reason === "reviewed" || reason === "not_useful";
}

/** Only explicit, standalone FYI cards may be filed without opening them. */
export function isBulkReviewableDecision(request: {
	kind: string;
	subject: string;
	prompt: string;
	workItemId?: string | null;
	caseId?: string | null;
	dueAt?: string | null;
	expiresAt?: string | null;
	metadata: Record<string, unknown>;
}) {
	const m = request.metadata;
	if (m.decisionDeck == null) return false;
	const card = DecisionEnvelopeSchema.safeParse(m.decisionDeck).data;
	const text = `${request.subject}\n${request.prompt}`;
	return (
		request.kind === "question" &&
		!request.workItemId &&
		!request.caseId &&
		!request.dueAt &&
		!request.expiresAt &&
		m.schema === undefined &&
		m.triage === undefined &&
		m.protected !== true &&
		m.protectedEffects === undefined &&
		(m.riskLevel === undefined || m.riskLevel === "low") &&
		m.approvalOperation === undefined &&
		m.externalAction === undefined &&
		m.decisionCard === undefined &&
		m.followThrough === undefined &&
		m.laneNudge === undefined &&
		m.laneHandoff === undefined &&
		m.localImport === undefined &&
		card?.kind === "decision" &&
		card.informational === true &&
		!card.expiresAt &&
		!decisionNeedsPerson(card) &&
		card.options.every((option) => option.effect === undefined) &&
		!credentialCard(text, m) &&
		humanReservedActionClasses(text).length === 0
	);
}
