import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import { copyTermPattern } from "@tedix/api-contract/utils/decision-card-copy-validation";
import type { FaceFactGap } from "./decision-card-face-facts";
import {
	DISTINCT_FACE_FACTS,
	FACE_WORD_TARGET,
} from "./decision-card-face-wording";

export const COMPACT_DECISION_TEXT_CHARS = 200;
const MAX_WRITING_CONTEXT_CHARS = 3000;
const RAW_IDENTIFIER = new RegExp(copySpec.rawIdentifierPattern, "gi");

/** Whole sentences up to a size; Details keeps the full source. */
export function leadingSentences(value: string, maxChars: number) {
	if (value.length <= maxChars) return value;
	const head = value.slice(0, maxChars);
	const end = Math.max(
		...[". ", "! ", "? ", "\n"].map((mark) => head.lastIndexOf(mark)),
	);
	return `${end > maxChars / 2 ? head.slice(0, end + 1).trimEnd() : head.trimEnd()} …`;
}

/**
 * The face facts a compact draft needs from a decision. The full decision
 * carries reasoning, previews and lessons of up to tens of thousands of
 * characters, which pushed first drafts past the model's time budget;
 * Details still shows all of it.
 */
export function compactDecision(
	decision: unknown,
	plain: (text: string) => string,
) {
	if (!decision || typeof decision !== "object" || Array.isArray(decision))
		return decision;
	const record = decision as Record<string, unknown>;
	const short = (value: unknown) =>
		typeof value === "string"
			? plain(leadingSentences(value, COMPACT_DECISION_TEXT_CHARS))
			: undefined;
	return {
		kind: typeof record.kind === "string" ? plain(record.kind) : record.kind,
		proposal: short(record.proposal),
		whyNow: short(record.whyNow),
		recommendation: short(record.recommendation),
		costOfWaiting: short(record.costOfWaiting),
		reversibility: record.reversibility,
		expiresAt: record.expiresAt,
		options: Array.isArray(record.options)
			? record.options.map((option: Record<string, unknown> | null) => ({
					label:
						typeof option?.label === "string"
							? plain(option.label)
							: option?.label,
					intent: option?.intent,
					consequence: short(option?.consequence),
					cost: short(option?.cost),
				}))
			: undefined,
	};
}

/** Banned terms the source uses, with their plain meaning when one is known. */
export function plainWordsFor(text: string) {
	const meanings = new Map(
		Object.entries(copySpec.plainTerms).map(([term, meaning]) => [
			term.toLowerCase(),
			meaning,
		]),
	);
	const found: Record<string, string> = {};
	for (const term of copySpec.bannedWords) {
		if (copyTermPattern([term]).test(text))
			found[term] =
				meanings.get(term.toLowerCase()) ?? "omit, or say what it does";
	}
	return Object.keys(found).length ? found : undefined;
}

export function writingContext(
	value: string,
	maxChars = MAX_WRITING_CONTEXT_CHARS,
): string {
	try {
		const parsed = JSON.parse(value) as {
			purpose?: string;
			preferences?: unknown[];
			lessons?: unknown[];
			summaryImprovements?: unknown[];
		};
		const selected = {
			purpose: parsed.purpose,
			preferences: [] as unknown[],
			lessons: [] as unknown[],
			summaryImprovements: [] as unknown[],
		};
		for (const key of [
			"summaryImprovements",
			"preferences",
			"lessons",
		] as const)
			for (const item of parsed[key] ?? []) {
				if (
					key === "lessons" &&
					!/\b(short|shorter|concise|plain|tone|writing|words?|sentences?|voice|jargon|format|titles?|body|recommendation|readability|intros?|context|cards?|company|met|cost|risk|draft|deadline)\b/i.test(
						JSON.stringify(item),
					)
				)
					continue;
				selected[key].push(item);
				if (JSON.stringify(selected).length > maxChars) selected[key].pop();
			}
		return JSON.stringify(selected);
	} catch {
		return value.slice(0, maxChars);
	}
}

export function redactCopyReferences(text: string): string {
	return text.replace(RAW_IDENTIFIER, "[reference]");
}

export function copyRepairFeedback(
	draft: unknown,
	failures: string[],
	schemaIssues?: readonly {
		code: string;
		path: PropertyKey[];
		message: string;
	}[],
	missingFacts: FaceFactGap[] = [],
	instructions: string[] = [],
) {
	const record =
		draft && typeof draft === "object"
			? (draft as Record<string, unknown>)
			: {};
	const text = [
		...[
			"title",
			"context",
			"body",
			"story",
			"whyMe",
			"recommendation",
			"stakes",
		].map((field) => record[field]),
		...(record.actionLabels && typeof record.actionLabels === "object"
			? Object.values(record.actionLabels)
			: []),
	]
		.filter((value): value is string => typeof value === "string")
		.join(" ");
	const displayed = record.story
		? [
				record.title,
				record.story,
				record.whyMe,
				record.recommendation,
				record.stakes,
				...(record.actionLabels && typeof record.actionLabels === "object"
					? Object.values(record.actionLabels)
					: []),
			]
				.filter((value): value is string => typeof value === "string")
				.join(" ")
		: text;
	const wordLimit =
		copySpec.faceWordLimit - (record.context ? copySpec.faceChromeWords : 0);
	if (failures.includes("overlap"))
		instructions = [...instructions, DISTINCT_FACE_FACTS];
	if (failures.includes("banned_words"))
		instructions = [
			...instructions,
			"Replace each bannedTerms entry with its everyday meaning throughout the card, including button labels.",
		];
	if (failures.includes("vague_ask"))
		instructions = [
			...instructions,
			"Name in the title the thing being decided, in the source's own words. A reader who sees only the title must know what the choice is about.",
		];
	return JSON.stringify({
		failedChecks: failures,
		instructions: instructions.length ? instructions : undefined,
		missingFaceFacts: missingFacts.length
			? {
					instruction: copySpec.faceFacts,
					facts: missingFacts.map(({ check, source }) => ({
						check,
						source: redactCopyReferences(source),
					})),
				}
			: undefined,
		schemaIssues: schemaIssues?.map(({ code, path, message }) => ({
			code,
			path: path.map(String).join("."),
			message,
		})),
		bannedTerms: copySpec.bannedWords.filter((term) =>
			copyTermPattern([term]).test(text),
		),
		wordBudget: {
			actual: (displayed.match(/\S+/gu) ?? []).length,
			limit: wordLimit,
			target: FACE_WORD_TARGET,
			instruction:
				"Rewrite below the target across title, context, body, whyMe, recommendation and supplied action labels. Omit story and stakes. Keep the actual consequence, essential numbers and source-supported reason.",
		},
		lengths: Object.fromEntries(
			Object.entries(copySpec.fields).map(([field, rule]) => [
				field,
				{
					actual:
						typeof record[field] === "string" ? record[field].length : null,
					limit: rule.maxLength,
				},
			]),
		),
		rejectedDraft: draft,
	});
}
