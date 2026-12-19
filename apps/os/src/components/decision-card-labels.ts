import type { DecisionCardAction } from "@/components/decision-card-types";
import { decisionText } from "@/shared/os-copy-decisions";

/** The card already labels the consequence "If yes:", so the sentence must not repeat it. */
export function withoutIfYes(body: string) {
	const rest = body.replace(/^\s*If yes[,:]?\s*/i, "");
	return rest.charAt(0).toUpperCase() + rest.slice(1);
}

const QUESTION_WORD = /^(?:who|whom|whose|what|which|when|where|why|how)\b/i;
/** Asks that need typed input even when phrased as an instruction. */
const INPUT_VERB =
	/^(?:choose|pick|select|set|name|enter|provide|give|share|write|describe|list|suggest|specify|tell|draft|add)\b/i;
const PREPOSITION = /^(?:to|for|with|on|in|at|by|from|into|onto|of)$/i;
const AUXILIARY =
	/^(?:is|are|am|was|were|should|shall|can|could|do|does|did|will|would|may|might|must|has|have|had)\b/i;

/**
 * A short summary always asks one question. It is a yes/no decision unless it
 * opens with a question word, asks for input or offers alternatives. A yes/no
 * primary states what yes does instead of asking for typed text.
 */
export function yesNoAnswerLabel(
	face: { title: string; actionLabels?: Record<string, string> },
	action: DecisionCardAction,
): string | null {
	const labels = face.actionLabels ?? {};
	const given =
		(Object.hasOwn(labels, action.id) ? labels[action.id] : undefined) ??
		(action.intent && Object.hasOwn(labels, action.intent)
			? labels[action.intent]
			: undefined);
	if (given) return given;
	const ask = face.title.trim().replace(/\?+$/, "").trim();
	if (
		!ask ||
		QUESTION_WORD.test(ask) ||
		INPUT_VERB.test(ask) ||
		/\bor\b/i.test(ask)
	)
		return null;
	const words = ask.split(/\s+/);
	if (AUXILIARY.test(ask) || words.length > 4) return decisionText("Yes");
	// "Keep dark-factory private" -> "Keep private": the verb and its result.
	if (words.length <= 2) return ask;
	return PREPOSITION.test(words.at(-2)!)
		? decisionText("Yes")
		: `${words[0]} ${words.at(-1)}`;
}
