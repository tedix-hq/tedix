import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import type { FaceFactGap } from "./decision-card-face-facts";
import {
	absoluteFaceDates,
	COMPACT_FACE_SYSTEM,
	FACE_WORD_TARGET,
	FACE_WORDING,
	plainFaceLine,
} from "./decision-card-face-trim";
import type { cardReaderPreferences } from "./decision-card-reader-preferences";
import {
	decisionCardSubject,
	NEXT_STEP_BODY,
	nextStepCard,
	subjectLine,
	subjectRepair,
} from "./decision-card-subject";

export type DecisionCardRequest = {
	orgId: string;
	targetId: string | null;
	subject: string;
	prompt: string;
	kind: string;
	metadata: Record<string, unknown>;
	createdAt?: string;
	workItemId?: string | null;
};

const MAX_WRITING_CONTEXT_CHARS = 3000;
// Production first drafts on gpt-oss-120b timed out above about 7,000 prompt
// characters. The compact instructions are about 2,600 of them, so the
// compact source keeps the request, preferences and decision short.
const COMPACT_WRITING_CONTEXT_CHARS = 600;
const COMPACT_PROMPT_CHARS = 1000;
const RAW_IDENTIFIER = new RegExp(copySpec.rawIdentifierPattern, "i");

export function decisionCardProducerContext(
	metadata: Record<string, unknown>,
): string {
	const supplied = Object.values(copySpec.producerContext).find(
		(context) => context === metadata.producerContext,
	);
	if (supplied) return supplied;
	const codexCapture =
		metadata.schema === "tedix.decision-capture.v1" &&
		metadata.source === "agent-turn-end" &&
		(metadata.host === "codex" || metadata.agentHarness === "codex");
	return codexCapture
		? copySpec.producerContext.codex
		: copySpec.producerContext.interaction;
}

/** Whole sentences up to a size; Details keeps the full source. */
function leadingSentences(value: string, maxChars: number) {
	if (value.length <= maxChars) return value;
	const head = value.slice(0, maxChars);
	const end = Math.max(
		...[". ", "! ", "? ", "\n"].map((mark) => head.lastIndexOf(mark)),
	);
	return `${end > maxChars / 2 ? head.slice(0, end + 1).trimEnd() : head.trimEnd()} …`;
}

const COMPACT_DECISION_TEXT_CHARS = 200;

/**
 * The face facts a compact draft needs from a decision. The full decision
 * carries reasoning, previews and lessons of up to tens of thousands of
 * characters, which pushed first drafts past the model's time budget;
 * Details still shows all of it.
 */
function compactDecision(decision: unknown, plain: (text: string) => string) {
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
function plainWordsFor(text: string) {
	const meanings = new Map(
		Object.entries(copySpec.plainTerms).map(([term, meaning]) => [
			term.toLowerCase(),
			meaning,
		]),
	);
	const found: Record<string, string> = {};
	for (const term of copySpec.bannedWords) {
		const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		if (new RegExp(`\\b${escaped}\\b`, "i").test(text))
			found[term] =
				meanings.get(term.toLowerCase()) ?? "omit, or say what it does";
	}
	return Object.keys(found).length ? found : undefined;
}

function writingContext(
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
		instructions = [
			...instructions,
			"Name the choice in title, the effect in body and a different reason in recommendation. Avoid repeating the same nouns and verbs.",
		];
	if (failures.includes("banned_words"))
		instructions = [
			...instructions,
			"Replace each bannedTerms entry with its everyday meaning throughout the card, including button labels.",
		];
	return JSON.stringify({
		failedChecks: failures,
		instructions: instructions.length ? instructions : undefined,
		missingFaceFacts: missingFacts.length
			? {
					instruction: copySpec.faceFacts,
					facts: missingFacts.map(({ check, source }) => ({
						check,
						source: source.replace(
							new RegExp(RAW_IDENTIFIER.source, "gi"),
							"[reference]",
						),
					})),
				}
			: undefined,
		schemaIssues: schemaIssues?.map(({ code, path, message }) => ({
			code,
			path: path.map(String).join("."),
			message,
		})),
		bannedTerms: copySpec.bannedWords.filter((term) =>
			new RegExp(`\\b${term}\\b`, "i").test(text),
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

export function buildDecisionCardContext(
	request: DecisionCardRequest,
	preferences: string,
	readerPreferences: Awaited<ReturnType<typeof cardReaderPreferences>>,
	compactPrompt = false,
) {
	const decision = request.metadata.decisionDeck;
	const filing =
		typeof decision === "object" &&
		decision !== null &&
		"classId" in decision &&
		decision.classId === "filing.project";
	const mustReturn = Boolean(
		filing &&
		"reasoning" in decision &&
		typeof decision.reasoning === "string" &&
		/no supplied project (?:brief )?fits(?!\s+better)|only a filing hint/i.test(
			decision.reasoning,
		),
	);
	const filingText = filing
		? (request.prompt.split("\n\nFiled automatically:")[0] ?? "")
		: "";
	const translatedTopics = Object.entries(copySpec.plainTerms)
		.filter(([term]) =>
			new RegExp(
				`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
				"i",
			).test(filingText),
		)
		.map(([, meaning]) => meaning)
		.join(" ");
	const filingWords = (
		`${filingText} ${translatedTopics}`.match(/[\p{L}\p{N}]{3,}/gu) ?? []
	)
		.filter((word) => word.length >= 4 || /^\p{Lu}{3}$/u.test(word))
		.map((word) => word.toLowerCase())
		.filter(
			(word) =>
				!copySpec.stopWords.includes(word) &&
				!copySpec.bannedWords.some((term) => term.toLowerCase() === word) &&
				!/^(?:this|that|with|from|your|have|been|will|only|please|requests?|check|review|make|show|fix|improve|whether|should|would|could|here|file|into|them|their|they)$/.test(
					word,
				),
		);
	const subject = filing ? null : decisionCardSubject(request);
	const nextStep = filing ? null : nextStepCard(request);
	const subjectInstructions = [
		...(subject && !subject.isReader ? [subjectRepair(subject)] : []),
		...(subject?.sensitive
			? [
					`The card adds "${subjectLine(subject)}" before your context; do not repeat it.`,
				]
			: []),
		...(nextStep
			? [
					`Clicking this card performs none of the step. The ask must name the real next step the reader does elsewhere. The card supplies IF YES itself: "${NEXT_STEP_BODY[nextStep]}"`,
				]
			: []),
	];
	const readerLanguage = readerPreferences.language;
	const english = !readerLanguage || /^en(?:-|$)/i.test(readerLanguage);
	const faceDecision = filing ? undefined : decision;
	// Filing reviews keep the full prompt; they never use the compact prompt.
	const compact = compactPrompt && !filing;
	// Writers copy the source's words, and banned words or relative days then
	// fail the first draft. The compact source already uses the everyday words
	// and absolute dates the face needs.
	const plain = (text: string) =>
		absoluteFaceDates(plainFaceLine(text, english), request.createdAt);
	const prompt = compact
		? plain(leadingSentences(request.prompt, COMPACT_PROMPT_CHARS))
		: request.prompt;
	const subjectText = compact ? plain(request.subject) : request.subject;
	const promptDecision = compact ? compactDecision(decision, plain) : decision;
	const source = JSON.stringify({
		preferences: compact
			? plainFaceLine(
					writingContext(preferences, COMPACT_WRITING_CONTEXT_CHARS),
					english,
				)
			: writingContext(preferences),
		...(readerPreferences.writingStyle
			? {
					readerWritingStyle: compact
						? plainFaceLine(readerPreferences.writingStyle, english)
						: readerPreferences.writingStyle,
				}
			: {}),
		...(readerLanguage ? { readerLanguage } : {}),
		...(subject
			? {
					affectedSubject: {
						name: subject.name,
						isReader: subject.isReader,
					},
				}
			: {}),
		...(subjectInstructions.length ? { cardRules: subjectInstructions } : {}),
		...(filing
			? {
					filingReview: {
						requestText: filingText,
						destinationQuestion: request.subject,
						reason: "reasoning" in decision ? decision.reasoning : null,
						confidence: "confidence" in decision ? decision.confidence : null,
						choices: ["Keep this filing", "Return this filing for correction"],
						requiredChoice: mustReturn
							? "Return this filing for correction"
							: null,
					},
				}
			: {
					subject: subjectText,
					prompt,
					kind: compact ? plain(request.kind) : request.kind,
					whyReader:
						compact && typeof request.metadata.reason === "string"
							? plain(
									leadingSentences(
										request.metadata.reason,
										COMPACT_DECISION_TEXT_CHARS,
									),
								)
							: request.metadata.reason,
					decision: promptDecision,
					producerContext: decisionCardProducerContext(request.metadata),
					// The decision's own options carry the same choices.
					sourceOptions:
						compact && decision ? undefined : request.metadata.sourceOptions,
					absoluteDates: request.metadata.absoluteDates,
					...(compact
						? {
								plainWords: plainWordsFor(
									JSON.stringify([subjectText, prompt, promptDecision]),
								),
							}
						: {}),
				}),
	}).replace(new RegExp(RAW_IDENTIFIER.source, "gi"), "[reference]");
	return {
		decision,
		filing,
		mustReturn,
		filingWords,
		subject,
		nextStep,
		subjectInstructions,
		readerLanguage,
		english,
		faceDecision,
		source,
	};
}

export function buildDecisionCardModelPrompt(
	filing: boolean,
	compact: boolean,
	repair: string,
) {
	return {
		rewriteInstruction: compact
			? undefined
			: [
					copySpec.rewritePass,
					copySpec.faceInstruction,
					filing ? "" : copySpec.faceFacts,
					FACE_WORDING,
				].join("\n"),
		validationFeedback: repair || undefined,
		system: compact
			? COMPACT_FACE_SYSTEM + (repair ? "\n" + copySpec.repair : "")
			: [
					copySpec.system,
					copySpec.effectAvailabilityInstruction,
					copySpec.rewriter,
					JSON.stringify({ plainLanguageExamples: copySpec.plainTerms }),
					copySpec.bannedWords.join(", "),
					JSON.stringify({ examples: copySpec.examples }),
					filing ? copySpec.filing : copySpec.faceFacts,
					repair ? copySpec.repair : "",
					copySpec.faceInstruction,
					FACE_WORDING,
				].join("\n"),
	};
}
