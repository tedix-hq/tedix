import type { AttentionDisplayCard, DeckCard } from "../schemas/attention";
import { DecisionCardPresentationSchema } from "../schemas/decision-card-presentation";
import { containsCardSecret } from "./card-secrets";
import { decisionCardActionLabel } from "./decision-card-copy";
import { checkDecisionCardCopy } from "./decision-card-copy-validation";

export function checkedCopy(value: unknown) {
	const copy = DecisionCardPresentationSchema.safeParse(value).data;
	return copy?.version === 2 &&
		copy.context &&
		!checkDecisionCardCopy(copy).length
		? copy
		: null;
}

export function displayOptions(
	decision: DeckCard["decision"] | undefined,
	factory: boolean,
	copy: ReturnType<typeof checkedCopy>,
): AttentionDisplayCard["options"] {
	if (decision) {
		const recommended = decision.options.find(
			(option) => option.intent === copy?.recommendedIntent,
		)?.id;
		return decision.options.map((option) => ({
			id: option.id,
			label: decisionCardActionLabel(
				copy,
				option.id,
				option.intent,
				option.label,
			),
			consequence: option.consequence,
			recommended: option.id === recommended,
		}));
	}
	if (!factory) return [];
	return [
		{
			id: "useful",
			label: decisionCardActionLabel(copy, "useful", "approve", "Useful"),
			consequence:
				"Records that this suggestion is useful; does not carry it out.",
			recommended: copy?.recommendedIntent === "approve",
		},
		{
			id: "not_useful",
			label: decisionCardActionLabel(
				copy,
				"not_useful",
				"reject",
				"Not useful",
			),
			consequence: "Records that this suggestion is not useful.",
			recommended: copy?.recommendedIntent === "reject",
		},
	];
}

export function attentionSource(source: string, osOrigin?: string): string {
	let origin: string | undefined;
	try {
		const url = new URL(osOrigin ?? "");
		if (url.protocol === "https:" && !url.username && !url.password)
			origin = url.origin;
	} catch {
		// Without a configured origin, retain a same-site relative link.
	}
	const fallback = `${origin ?? ""}/work`;
	if (containsCardSecret(source)) return fallback;
	if (/^\/(?!\/)/.test(source) && !/[\\\u0000-\u0020]/.test(source))
		return `${origin ?? ""}${source}`;
	try {
		const url = new URL(source);
		if (url.protocol === "https:" && !url.username && !url.password)
			return url.href;
	} catch {
		/* Opaque evidence references are displayed in the OS. */
	}
	return fallback;
}
