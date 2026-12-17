import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import {
	checkDecisionCardCopy,
	recommendationIssues,
} from "@tedix/api-contract/utils/decision-card-copy";
import { missingDecisionFaceFacts } from "./decision-card-face-facts";

export const FACE_WORD_TARGET = 36;
export const FACE_WORDING = [
	"Write the title, context, body, whyMe and recommendation as separate lines. Code joins context and body and supplies the question mark.",
	'Also return an object named "short" with shorter versions of title, context, body and whyMe. Each alternative must stand on its own and keep the same meaning, names, dates, costs and caveats. Use everyday words in both versions. Code chooses what fits.',
	"Start English recommendations with an explicit answer like 'Yes:', 'No:' or 'Wait:', or the offered action itself. Follow with a specific reason of at least three words. Choose the answer from the source.",
].join("\n");

export const COMPACT_FACE_SYSTEM = [
	copySpec.system,
	copySpec.effectAvailabilityInstruction,
	copySpec.faceFacts,
	`Keep the displayed copy under ${FACE_WORD_TARGET} words. State why the reader is needed, or say if unknown. Apply readerWritingStyle ahead of learned style. Keep source dates absolute with their year and any supplied time zone.`,
	"Omit stakes and story. Include actionLabels only for supplied choices, using their IDs or intents and at most three words per label. Use everyday language and omit these terms:",
	copySpec.bannedWords.join(", "),
	FACE_WORDING,
].join("\n");

export const shorterFields = ["whyMe", "context", "body", "title"] as const;

/** Try complete phrases before asking the writer again. Never slice decision text. */
export function* faceWordingCandidates(
	value: unknown,
): Generator<Record<string, unknown>> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		yield {};
		return;
	}
	// The writer sometimes names the alternatives "shorter"; both mean the same object.
	const {
		short: named,
		shorter,
		story: _story,
		...draft
	} = value as Record<string, unknown>;
	const short = named ?? shorter;
	yield { ...draft };
	if (!short || typeof short !== "object") return;
	const alternate = short as Record<string, unknown>;
	const concreteValues = (line: string): string[] =>
		line.match(/[\w.+-]+@[\w.-]+|\d[\d.,:/-]*\d|\d/gu) ?? [];
	const fields = shorterFields.filter((field) => {
		const original = draft[field];
		const shorter = alternate[field];
		if (typeof shorter !== "string" || shorter === original) return false;
		if (typeof original !== "string") return true;
		const values = concreteValues(shorter);
		return concreteValues(original).every((value) => values.includes(value));
	});
	for (let mask = 1; mask < 2 ** fields.length; mask++) {
		const candidate = { ...draft };
		for (const [index, field] of fields.entries()) {
			if (mask & (1 << index)) candidate[field] = alternate[field];
		}
		yield candidate;
	}
}

export function plainFaceLine(line: string, english: boolean) {
	if (!english) return line;
	// These nouns have a single everyday equivalent in decision copy.
	const terms: Record<string, string> = {
		workflow: "process",
		workflows: "processes",
		"work item": "task",
		"work items": "tasks",
		canonical: "official",
		revision: "version",
		revisions: "versions",
	};
	return line.replace(
		/\b(?:workflows?|work items?|canonical|revisions?)\b/gi,
		(word) => {
			const plain = terms[word.toLowerCase()]!;
			return /^[A-Z]/.test(word)
				? plain[0]!.toUpperCase() + plain.slice(1)
				: plain;
		},
	);
}

// Shorten stock phrasing without cutting a sentence, name, amount, or qualification.
export function compactFaceLine(line: string, english: boolean) {
	const singleLine = line.replace(/\s+/gu, " ").trim();
	if (!english) return singleLine;
	return singleLine
		.replace(/\b[iI]n order to\b/g, (phrase) =>
			phrase[0] === "I" ? "To" : "to",
		)
		.replace(/\b[dD]ue to the fact that\b/g, (phrase) =>
			phrase[0] === "D" ? "Because" : "because",
		)
		.replace(/\b[aA]t this point in time\b/g, (phrase) =>
			phrase[0] === "A" ? "Now" : "now",
		)
		.replace(/\b[aA]s a result of\b/g, (phrase) =>
			phrase[0] === "A" ? "Because of" : "because of",
		);
}

export function trimFaceCopy(
	copy: Parameters<typeof checkDecisionCardCopy>[0],
	decision: unknown,
	readerLanguage?: string | null,
) {
	let issues = checkDecisionCardCopy(copy);
	const needsFit = () => issues.includes("face_word_limit");
	if (copy.stakes && (needsFit() || issues.includes("banned_words"))) {
		const withoutStakes = { ...copy, stakes: undefined };
		if (!missingDecisionFaceFacts(withoutStakes, decision).length) {
			delete copy.stakes;
			issues = checkDecisionCardCopy(copy);
		}
	}
	if (
		!needsFit() &&
		!issues.includes("action_label_length") &&
		!issues.includes("banned_words")
	)
		return issues;

	if (
		copy.actionLabels &&
		(needsFit() ||
			issues.includes("action_label_length") ||
			issues.includes("banned_words")) &&
		!recommendationIssues(
			{ recommendation: copy.recommendation },
			readerLanguage,
		).length
	) {
		// The original choices have their own labels.
		delete copy.actionLabels;
		issues = checkDecisionCardCopy(copy);
	}
	if (!needsFit()) return issues;

	const english = !readerLanguage || /^en(?:-|$)/i.test(readerLanguage);
	for (const field of [
		"title",
		"context",
		"body",
		"story",
		"whyMe",
		"recommendation",
	] as const) {
		const value = copy[field];
		if (value) copy[field] = compactFaceLine(value, english);
	}
	return checkDecisionCardCopy(copy);
}
