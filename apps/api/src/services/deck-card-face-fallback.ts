import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import {
	DecisionCardPresentationSchema,
	type DecisionCardPresentation,
} from "@tedix/api-contract/schemas/decision-card-presentation";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { decisionCardFallbackTitle } from "@tedix/api-contract/utils/decision-card-copy";
import {
	checkDecisionCardCopy,
	recommendationIssues,
} from "@tedix/api-contract/utils/decision-card-copy-validation";
import { hasRelativeCardDates } from "@tedix/api-contract/utils/decision-card-dates";
import {
	deckCardWritingSource,
	faceKeepsSubject,
} from "./deck-card-face-source";
import { missingDecisionFaceFacts } from "./decision-card-face-facts";
import {
	decisionCardSubject,
	NEXT_STEP_BODY,
	nextStepCard,
	subjectIssues,
	subjectLine,
} from "./decision-card-subject";

/** The first whole sentence of a source line; decision text is never cut mid-sentence. */
function firstSentence(value: unknown) {
	if (typeof value !== "string") return null;
	const line = value.replace(/\s+/gu, " ").trim();
	const sentence = /^.+?[.!?。！？](?=\s|$)/u.exec(line)?.[0] ?? line;
	return sentence || null;
}

/**
 * When the writer cannot meet the copy checks, the face is assembled from the
 * decision's own fields: why now, what yes does, and its recommendation. A face
 * that still fails a check gives way to fallbackDeckCardFace.
 */
export function deterministicDeckCardFace(
	card: DeckCard,
	source: ReturnType<typeof deckCardWritingSource>,
): DecisionCardPresentation | null {
	const decision = card.decision;
	if (!decision) return null;
	const step = nextStepCard(source);
	const approve = decision.options.find(
		(option) => option.intent === "approve",
	);
	const proposal = firstSentence(decision.proposal)?.replace(
		/[.!?。！？]+$/u,
		"",
	);
	const context = firstSentence(decision.whyNow);
	const body = step
		? NEXT_STEP_BODY[step]
		: firstSentence(approve?.consequence);
	const recommendation = firstSentence(decision.recommendation);
	const whyMe =
		firstSentence(source.metadata.reason) ?? "This decision was sent to you.";
	if (!proposal || !context || !body || !recommendation) return null;
	const sentence = (line: string) =>
		/[.!?。！？]$/u.test(line) ? line : `${line}.`;
	const face = DecisionCardPresentationSchema.options[1].safeParse({
		version: 2,
		title: `${proposal}?`,
		context,
		story: `${sentence(context)} ${sentence(body)}`,
		whyMe,
		body,
		recommendation,
		effectStatus: "known",
	});
	if (!face.success) return null;
	const copy = face.data;
	const facts = {
		...decision,
		options: decision.options.map(({ effect: _, ...option }) => option),
	};
	if (
		containsCardSecret(copy) ||
		checkDecisionCardCopy(copy).length ||
		recommendationIssues(copy).length ||
		hasRelativeCardDates(JSON.stringify(copy)) ||
		missingDecisionFaceFacts(copy, facts).length ||
		!faceKeepsSubject(copy, source)
	)
		return null;
	return copy;
}

/** Fixed, plain lines per card source for the fallback face. */
const FALLBACK_LINES = {
	factory: {
		context: "A suggested next step is ready for review.",
		body: "Records whether this suggestion helps; nothing is sent.",
		effectStatus: "known",
	},
	workApproval: {
		context: "A task is paused until this is approved.",
		body: "Records your approval only; it does not finish the task.",
		effectStatus: "known",
	},
	runtimeApproval: {
		context: "A saved action is paused until it is approved.",
		body: "Lets the saved action go ahead as Details describe.",
		effectStatus: "unknown",
	},
	request: {
		context: "Someone is waiting on your answer.",
		body: "Records your answer for whoever asked.",
		effectStatus: "known",
	},
} as const;
const FALLBACK_TITLE = "Review this request?";
const FALLBACK_WHY_ME = "This was sent to you.";
const FALLBACK_RECOMMENDATION = "Open Details first to see the full request.";

/**
 * The face shown when neither the writer nor the decision's own fields give a
 * checked face: the request's own title, or a fixed one, with plain lines for
 * its source. It points the reader to Details, so it is shown but not saved,
 * and the writer is retried on its normal schedule.
 */
export function fallbackDeckCardFace(
	card: DeckCard,
	source = deckCardWritingSource(card),
): DecisionCardPresentation | null {
	const lines = card.factory
		? FALLBACK_LINES.factory
		: card.workApproval
			? FALLBACK_LINES.workApproval
			: card.runtimeApproval
				? FALLBACK_LINES.runtimeApproval
				: FALLBACK_LINES.request;
	const step = nextStepCard(source);
	const body = step ? NEXT_STEP_BODY[step] : lines.body;
	const subject = decisionCardSubject(source);
	const named = subject && !subject.isReader ? subjectLine(subject) : null;
	const context = named ?? lines.context;
	// Two or three sentences: a two-sentence reminder body leaves room for one.
	const story = `${context} ${body}`;
	const sourceTitle = decisionCardFallbackTitle(
		source.subject,
		copySpec.fields.title.maxLength - 1,
	).replace(/[.!?。！？]+$/u, "");
	const titles = [`${sourceTitle}?`, FALLBACK_TITLE];
	const whyMes = [firstSentence(source.metadata.reason), FALLBACK_WHY_ME];
	for (const title of titles)
		for (const whyMe of whyMes) {
			if (!whyMe) continue;
			const face = DecisionCardPresentationSchema.options[1].safeParse({
				version: 2,
				title,
				context,
				story,
				whyMe,
				body,
				recommendation: FALLBACK_RECOMMENDATION,
				effectStatus: lines.effectStatus,
			});
			if (
				face.success &&
				!containsCardSecret(face.data) &&
				!checkDecisionCardCopy(face.data).length &&
				!hasRelativeCardDates(JSON.stringify(face.data)) &&
				!subjectIssues(face.data, subject).length
			)
				return face.data;
		}
	return null;
}
