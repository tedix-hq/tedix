import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import { copyTermPattern } from "@tedix/api-contract/utils/decision-card-copy-validation";
import { absoluteFaceDates, plainFaceLine } from "./decision-card-face-trim";
import {
	COMPACT_FACE_SYSTEM,
	FACE_WORDING,
} from "./decision-card-face-wording";
import {
	COMPACT_DECISION_TEXT_CHARS,
	compactDecision,
	leadingSentences,
	plainWordsFor,
	redactCopyReferences,
	writingContext,
} from "./decision-card-prompt-copy";
import type { cardReaderPreferences } from "./decision-card-reader-preferences";
import {
	decisionCardSubject,
	NEXT_STEP_BODY,
	nextStepCard,
	subjectLine,
	subjectRepair,
} from "./decision-card-subject";

export { copyRepairFeedback } from "./decision-card-prompt-copy";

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

// Keep the source bounded alongside the compact writer instructions.
const COMPACT_WRITING_CONTEXT_CHARS = 600;
const COMPACT_PROMPT_CHARS = 1000;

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
		.filter(([term]) => copyTermPattern([term]).test(filingText))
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
	});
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
		source: redactCopyReferences(source),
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
