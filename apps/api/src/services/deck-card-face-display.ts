import { decisionAnswerCopy } from "@tedix/api-contract/utils/decision-answer-copy";
import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import {
	decisionCardFaceText,
	decisionCardFallbackTitle,
} from "@tedix/api-contract/utils/decision-card-copy";
import {
	checkDecisionCardCopy,
	isVagueAsk,
} from "@tedix/api-contract/utils/decision-card-copy-validation";
import { renderDecisionCardDates } from "@tedix/api-contract/utils/decision-card-dates";
import { cardPresentationSourceFingerprint } from "./card-presentation-source";
import { fallbackDeckCardFace } from "./deck-card-face-fallback";
import { NEXT_STEP_BODY, nextStepCard } from "./decision-card-subject";
import {
	deckCardWritingSource,
	faceKeepsSubject,
} from "./deck-card-face-source";

export function displayDeckCard(
	card: DeckCard,
	presentation: DeckCard["presentation"],
	unavailable = false,
): DeckCard {
	// A card whose writing failed shows its fixed fallback face, never an empty one.
	presentation ??= unavailable ? fallbackDeckCardFace(card) : null;
	if (presentation?.version === 2) {
		const step = nextStepCard(deckCardWritingSource(card));
		const fixedEffect = step && presentation.body === NEXT_STEP_BODY[step];
		presentation = decisionAnswerCopy(
			presentation,
			fixedEffect ? undefined : card.interaction?.request,
		);
	}
	const rendered = presentation
		? renderDecisionCardDates(
				presentation,
				[card.dueAt, card.deadline].filter((date): date is string =>
					Boolean(date),
				),
			)
		: null;
	return {
		...card,
		presentation: presentation ?? null,
		label:
			rendered?.title ??
			decisionCardFallbackTitle(
				(isVagueAsk(card.label) && card.interaction?.workItem?.title) ||
					card.label,
			),
		faceText:
			!presentation && unavailable
				? copySpec.unavailableFace
				: decisionCardFaceText(rendered, card.decision?.confidence ?? null),
	};
}

/** Stored recipient copy can render without preferences, cache reads or model calls. */
export async function storedDeckCardFaces(cards: DeckCard[]) {
	return Promise.all(
		cards.map(async (card) => {
			const request = card.interaction?.request;
			const source = deckCardWritingSource(card);
			const copy = DecisionCardPresentationSchema.safeParse(
				request?.metadata.cardPresentation,
			).data;
			const valid =
				request &&
				copy?.version === 2 &&
				!containsCardSecret(source) &&
				!containsCardSecret(copy) &&
				copy.sourceFingerprint ===
					(await cardPresentationSourceFingerprint(request)) &&
				!checkDecisionCardCopy(copy).length &&
				faceKeepsSubject(copy, source);
			return displayDeckCard(card, valid ? copy : null);
		}),
	);
}
