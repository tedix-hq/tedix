import copySpec from "../assets/decision-card-copy.v2.json";
import { containsCardSecret } from "./card-secrets";
import type { CardCopy } from "./decision-card-copy-types";
import {
	checkDecisionCardCopy,
	isBareActionTitle,
	isVagueAsk,
	UNNAMED_ASK_TITLE,
	withoutListPrefix,
} from "./decision-card-copy-validation";

const LEAN_PREFIX = /^\s*(?:(?:I |we )?(?:recommend|suggest)(?:ing)?:?\s+)?/i;
const LEAN_LATER =
	/^(?:wait|hold|defer|postpone|pause|snooze|skip|not (?:yet|now)|later)\b/i;
const LEAN_REJECT =
	/^(?:no\b(?!\s+(?:need|problem|risk|harm|change))|decline|deny|reject|dismiss|drop|cancel|don['’]t|do not|never)\b/i;

/**
 * Which answer a written recommendation starts with. "Wait — the dates are
 * not confirmed" leans "later", so the card must not highlight Yes beside it.
 * Null when the opening words name neither waiting nor declining.
 */
export function recommendationLean(
	recommendation: string | null | undefined,
): "reject" | "later" | null {
	const text = (recommendation ?? "").replace(LEAN_PREFIX, "");
	if (LEAN_LATER.test(text)) return "later";
	if (LEAN_REJECT.test(text)) return "reject";
	return null;
}

/** The face labels the consequence "If yes:", so generated bodies must not repeat it. */
function consequenceWithoutIfYes(body: string): string {
	const rest = body.replace(/^\s*(?:If yes[,:]?\s*)+/i, "");
	return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/** One plain-text face for MCP and terminal fallbacks. Source details carry no implied authority. */
export function decisionCardFaceText(
	copy: (CardCopy & { version: number }) | null | undefined,
	confidence: number | null = null,
): string {
	if (
		!copy ||
		copy.version !== 2 ||
		!copy.context ||
		checkDecisionCardCopy(copy).length
	)
		return copySpec.pendingFace;
	return [
		copy.title,
		copy.story ?? copy.context,
		copy.whyMe ? `Why you: ${copy.whyMe}` : null,
		copy.story ? null : `If yes: ${consequenceWithoutIfYes(copy.body)}`,
		`${copy.recommendation}${confidence === null ? "" : ` · ${Math.round(confidence * 100)}% sure`}`,
		copy.stakes,
		...Object.values(copy.actionLabels ?? {}),
	]
		.filter(Boolean)
		.join("\n");
}

export function decisionCardActionLabel(
	copy: CardCopy | null | undefined,
	id: string,
	intent: string | undefined,
	fallback: string,
): string {
	const labels = copy?.actionLabels;
	for (const key of [id, intent])
		if (
			key &&
			labels &&
			Object.hasOwn(labels, key) &&
			typeof labels[key] === "string"
		) {
			// A decline never reads as agreement, even if generated copy says so.
			if (
				intent === "reject" &&
				/^(?:yes|ok|okay|approve|accept|confirm)\b/i.test(labels[key]!)
			)
				return fallback;
			return labels[key]!;
		}
	return fallback;
}

/** Headline when no checked story exists: the original request text, never the pending or unavailable placeholder. */
export function decisionCardFallbackTitle(
	label: string | null | undefined,
	limit: number = copySpec.fields.title.maxLength,
): string {
	const plain = withoutListPrefix((label ?? "").replace(/\s+/g, " ").trim());
	if (
		!plain ||
		plain === copySpec.pendingTitle ||
		plain === copySpec.unavailableTitle ||
		isBareActionTitle(plain) ||
		isVagueAsk(plain) ||
		containsCardSecret(plain)
	)
		return UNNAMED_ASK_TITLE;
	if (plain.length <= limit) return plain;
	const cut = plain.slice(0, limit - 1);
	const atWord = cut.lastIndexOf(" ");
	return `${(atWord > limit / 2 ? cut.slice(0, atWord) : cut).replace(/[\s,;:.!?-]+$/, "")}…`;
}
