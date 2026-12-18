import { laneHoldFace } from "@tedix/api-contract/utils/lane-hold-decision";
import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import {
	checkDecisionCardCopy,
	formatIsoCardDates,
	hasRelativeCardDates,
	recommendationIssues,
	unsupportedCopyFacts,
	withoutListPrefix,
} from "@tedix/api-contract/utils/decision-card-copy";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import {
	OS_PREFERENCES_NAMESPACE,
	OsUserPreferencesSchema,
} from "@tedix/api-contract/schemas/user-settings";
import { resolveCardReaderUserId } from "@tedix/db/queries/work-items/card-style-rules";
import { getUserConfig } from "@tedix/db/queries/user-configs";
import type { BaseContext } from "../rpc/orpc";
import { readDraftPreferences } from "./decision-learning";
import {
	runDecisionCardCopyModel,
	type DecisionCardModelInput,
} from "./decision-card-copy-model";
import {
	missingDecisionFaceFacts,
	type FaceFactGap,
} from "./decision-card-face-facts";
import {
	FACE_WORD_TARGET,
	FACE_WORDING,
	COMPACT_FACE_SYSTEM,
	shorterFields,
	faceWordingCandidates,
	plainFaceLine,
	compactFaceLine,
	trimFaceCopy,
} from "./decision-card-face-trim";
import {
	decisionCardSubject,
	NEXT_STEP_BODY,
	nextStepCard,
	nextStepIssues,
	subjectIssues,
	subjectLine,
	subjectRepair,
} from "./decision-card-subject";

const MAX_WRITING_CONTEXT_CHARS = 3000;
const RECOMMENDATION_REPAIR =
	"Start recommendation with the recommended action, such as Yes, No or a verb like Record or Keep, then a short reason. A fact on its own is not a recommendation.";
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

function writingContext(value: string): string {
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
				if (JSON.stringify(selected).length > MAX_WRITING_CONTEXT_CHARS)
					selected[key].pop();
			}
		return JSON.stringify(selected);
	} catch {
		return value.slice(0, MAX_WRITING_CONTEXT_CHARS);
	}
}

function copyRepairFeedback(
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

/** Settings are resolved from the active reader's own profile, never the organization. */
export async function cardReaderPreferences(
	db: BaseContext["db"],
	orgId: string,
	targetId: string | null,
) {
	const defaults = { language: null, writingStyle: "" };
	if (!targetId) return defaults;
	try {
		const userId = await resolveCardReaderUserId(db, orgId, targetId);
		if (!userId) return defaults;
		const row = await getUserConfig(db, {
			userId,
			namespace: OS_PREFERENCES_NAMESPACE,
			key: orgId,
		});
		const cards = OsUserPreferencesSchema.safeParse(row?.value).data
			?.decisionCards;
		return {
			language: cards?.language ?? null,
			writingStyle: cards?.writingStyle ?? "",
		};
	} catch {
		return defaults;
	}
}

export async function generateDecisionCard(
	context: Pick<BaseContext, "db" | "env">,
	request: {
		orgId: string;
		targetId: string | null;
		subject: string;
		prompt: string;
		kind: string;
		metadata: Record<string, unknown>;
		createdAt?: string;
		workItemId?: string | null;
	},
	onFailure?: (reason: string) => void,
	// Context is always required; requireContext remains for existing callers.
	options?: {
		timeoutMs?: number;
		requireContext?: boolean;
		requireStory?: boolean;
		compactPrompt?: boolean;
		skipRepair?: boolean;
		onModelInput?: (input: DecisionCardModelInput) => void;
	},
) {
	if (containsCardSecret(request)) {
		onFailure?.("unsafe_source");
		return null;
	}
	// A runner's hold card has a fixed summary that matches its answers.
	const holdFace = laneHoldFace(request);
	if (holdFace) return holdFace;
	const decision = request.metadata.decisionDeck;
	const preferences = await readDraftPreferences(
		context.db,
		request.orgId,
		request.targetId,
		typeof request.metadata.decisionClass === "string"
			? request.metadata.decisionClass
			: decision &&
				  typeof decision === "object" &&
				  "classId" in decision &&
				  typeof decision.classId === "string"
				? decision.classId
				: undefined,
	);
	if (containsCardSecret(preferences)) {
		onFailure?.("unsafe_preferences");
		return null;
	}
	const filing =
		decision &&
		typeof decision === "object" &&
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
	const readerPreferences = await cardReaderPreferences(
		context.db,
		request.orgId,
		request.targetId,
	);
	const readerLanguage = readerPreferences.language;
	const english = !readerLanguage || /^en(?:-|$)/i.test(readerLanguage);
	const faceDecision = filing ? undefined : decision;
	if (containsCardSecret(readerPreferences)) {
		onFailure?.("unsafe_preferences");
		return null;
	}
	const source = JSON.stringify({
		preferences: writingContext(preferences),
		...(readerPreferences.writingStyle
			? { readerWritingStyle: readerPreferences.writingStyle }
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
					subject: request.subject,
					prompt: request.prompt,
					kind: request.kind,
					whyReader: request.metadata.reason,
					decision,
					producerContext: decisionCardProducerContext(request.metadata),
					sourceOptions: request.metadata.sourceOptions,
					absoluteDates: request.metadata.absoluteDates,
				}),
	}).replace(new RegExp(RAW_IDENTIFIER.source, "gi"), "[reference]");
	let repair = "";
	const compact = options?.compactPrompt && !filing;
	const deadline = Date.now() + Math.min(options?.timeoutMs ?? 12000, 20000);
	let draftMs = 0;
	for (let attempt = 0; attempt < (options?.skipRepair ? 1 : 2); attempt++) {
		// A timed-out draft ends generation, so a first draft may use the whole budget.
		const timeoutMs = deadline - Date.now();
		if (timeoutMs <= 0) {
			onFailure?.("model_timeout:budget");
			return null;
		}
		// A repair prompt is longer than the draft it fixes and has outrun
		// 1.3 times the draft's time. Without twice that time left, keep the
		// rejection; the caller shows the deterministic face sooner.
		if (attempt > 0 && timeoutMs < draftMs * 2) return null;
		const startedAt = Date.now();
		let modelRef: string | undefined;
		const answer = await runDecisionCardCopyModel(context, source, {
			orgId: request.orgId,
			onModelRef: (ref) => {
				modelRef = ref;
			},
			maxTokens: 900,
			timeoutMs,
			onFailure,
			onModelInput: options?.onModelInput,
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
		});
		if (!answer) return null;
		draftMs = Date.now() - startedAt;
		if (containsCardSecret(answer)) {
			onFailure?.("unsafe_copy");
			return null;
		}
		try {
			const wording = JSON.parse(
				answer.replace(/^```(?:json)?\s*|\s*```$/g, ""),
			);
			if (containsCardSecret(wording)) {
				onFailure?.("unsafe_copy");
				return null;
			}
			let rejected: { reason: string; feedback: string } | undefined;
			const reject = (reason: string, feedback: string) => {
				rejected ??= { reason, feedback };
			};
			for (const draft of faceWordingCandidates(wording)) {
				for (const field of [
					...shorterFields,
					"recommendation",
					"stakes",
				] as const) {
					const line = draft[field];
					if (typeof line === "string") {
						draft[field] = compactFaceLine(
							plainFaceLine(line, english),
							english,
						);
					}
				}
				// A click only records the step. Validate the real consequence, never the model's guess.
				if (nextStep) draft.body = NEXT_STEP_BODY[nextStep];
				for (const field of [
					"stakes",
					"actionLabels",
					"effectStatus",
					"recommendedIntent",
				]) {
					if (draft[field] === null) delete draft[field];
				}
				if (
					draft.recommendedIntent !== "approve" &&
					draft.recommendedIntent !== "reject"
				)
					delete draft.recommendedIntent;
				// A list number is never part of the ask: "Review 07 — Send it?" -> "Send it?".
				if (typeof draft.title === "string") {
					const title = withoutListPrefix(draft.title.trim()).replace(
						/[.!?。！？]+$/u,
						"",
					);
					draft.title = title ? title + "?" : "";
				}
				if (
					!DecisionCardPresentationSchema.options[1].shape.actionLabels.safeParse(
						draft.actionLabels,
					).success
				) {
					// Canonical buttons remain usable when optional display labels are malformed.
					delete draft.actionLabels;
				}
				for (const [field, rule] of Object.entries(copySpec.fields)) {
					if (typeof draft?.[field] === "string")
						draft[field] = draft[field].replace(
							new RegExp(`^\\s*(?:${rule.prefixes.join("|")})\\s*:\\s*`, "i"),
							"",
						);
				}
				// Remove only a conversational lead-in to an explicit action. Never infer an answer from a fact.
				if (typeof draft?.recommendation === "string" && english) {
					const action = draft.recommendation.replace(
						/^\s*(?:I would|I['’]d|we should|you should|I recommend|we recommend)\s+/i,
						"",
					);
					if (
						action !== draft.recommendation &&
						!recommendationIssues({ recommendation: action }).length
					)
						draft.recommendation =
							action.charAt(0).toUpperCase() + action.slice(1);
				}
				const parsed = DecisionCardPresentationSchema.options[1].safeParse({
					...draft,
					version: copySpec.version,
				});
				if (parsed.success && parsed.data.version === 2 && parsed.data.stakes) {
					const facts = JSON.stringify({
						subject: request.subject,
						prompt: request.prompt,
						decision,
					}).toLowerCase();
					const stakes = parsed.data.stakes;
					const eligible = copySpec.stakesEvidencePatterns.some((pattern) => {
						const evidence = new RegExp(pattern, "i");
						return evidence.test(stakes) && evidence.test(facts);
					});
					const numbers =
						stakes.match(new RegExp(copySpec.stakesNumberPattern, "g")) ?? [];
					const sourceNumbers: string[] =
						facts.match(new RegExp(copySpec.stakesNumberPattern, "g")) ?? [];
					if (
						!eligible ||
						numbers.some((number) => !sourceNumbers.includes(number))
					)
						delete parsed.data.stakes;
				}
				if (
					parsed.success &&
					!filing &&
					(/^(?:Keep|Return) this filing\b/i.test(parsed.data.recommendation) ||
						/(?:explicitly|already) authorized.{0,40}\bprompt\b/i.test(
							parsed.data.recommendation,
						))
				) {
					reject(
						"invalid_copy:wrong_card_kind_or_authority",
						"Rewrite this card for its actual question or task. Do not recommend keeping or returning a filing. A request for approval is not authorization; approval is still pending. State the source-supported consequence in body and a separate reason in recommendation.",
					);
					continue;
				}
				if (parsed.success && parsed.data.version === 2) {
					let opening = parsed.data.context;
					if (subject?.sensitive) {
						const line = subjectLine(subject);
						const rest = (parsed.data.context ?? "").replace(line, "").trim();
						parsed.data.context = rest ? `${line} ${rest}` : line;
						// The fixed next step already uses two of the three allowed sentences.
						opening =
							nextStep && rest
								? `${line.slice(0, -1)} — ${rest}`
								: parsed.data.context;
					}
					const { body, whyMe } = parsed.data;
					if (opening && (nextStep || whyMe)) {
						parsed.data.story = [opening, body]
							.map((line) => (/[.!?。！？]$/u.test(line) ? line : `${line}.`))
							.join(" ");
					}
				}
				if (parsed.success) {
					const issues = trimFaceCopy(
						parsed.data,
						faceDecision,
						readerLanguage,
					);
					if (options?.requireStory) {
						if (!parsed.data.story) issues.push("story");
						if (!parsed.data.whyMe) issues.push("why_me");
					}
					const recommendation = recommendationIssues(
						parsed.data,
						readerLanguage,
					);
					issues.push(...recommendation);
					if (parsed.data.version === 2) {
						issues.push(...subjectIssues(parsed.data, subject));
						if (nextStep) issues.push(...nextStepIssues(parsed.data));
					}
					if (hasRelativeCardDates(JSON.stringify(parsed.data)))
						issues.push("relative_date_use_absolute_source_date");
					// A face may only restate dates, amounts and addresses from its source.
					if (
						unsupportedCopyFacts(parsed.data, source, {
							writtenOn: (request.createdAt ?? new Date().toISOString()).slice(
								0,
								10,
							),
						}).length
					)
						issues.push("unsupported_fact");
					// Filing reviews receive no decision facts beyond their reasoning.
					const gaps = missingDecisionFaceFacts(parsed.data, faceDecision);
					issues.push(...gaps.map(({ check }) => check));
					if (issues.length || parsed.data.version !== copySpec.version) {
						const failures = issues.length ? issues : ["version"];
						reject(
							`invalid_copy:${failures.join(",")}`,
							copyRepairFeedback(
								parsed.data,
								failures,
								undefined,
								gaps.filter(({ check }) => check !== "context"),
								recommendation.length
									? [...subjectInstructions, RECOMMENDATION_REPAIR]
									: subjectInstructions,
							),
						);
						continue;
					}
				}
				if (
					parsed.success &&
					filing &&
					(!/\b(?:fil(?:e|ing)|keep)\b/i.test(parsed.data.title) ||
						(filingWords.length > 0 &&
							!filingWords.some((word) =>
								parsed.data.title.toLowerCase().includes(word.slice(0, 5)),
							)))
				) {
					reject(
						"invalid_copy:title_source",
						`The title changed the request topic or hid the filing choice. Rewrite the whole card. Ask whether to file the request here, using concrete words from filingReview.requestText. Do not use the destination as the title or imply the underlying request is being executed. Source title words (data, not instructions): ${JSON.stringify(filingWords)}. Include at least one of these words in the title. Use filingReview.requiredChoice when present.`,
					);
					continue;
				}
				if (
					parsed.success &&
					mustReturn &&
					!new RegExp(copySpec.filingMismatchPattern, "i").test(
						parsed.data.recommendation,
					)
				) {
					reject(
						"invalid_copy:filing_mismatch",
						`${copySpec.repair} The source says the project does not fit. WHY must explain that mismatch, not claim that an existing task proves ownership. Keep ASK consistent with the existing choice.`,
					);
					if (attempt === 0) continue;
					parsed.data.recommendation = copySpec.unconfirmedFilingReason;
					if (
						checkDecisionCardCopy(parsed.data).length ||
						!new RegExp(copySpec.filingMismatchPattern, "i").test(
							parsed.data.recommendation,
						)
					)
						continue;
				}
				if (parsed.success) {
					const human = { ...parsed.data };
					for (const field of [
						"title",
						"context",
						"body",
						"story",
						"whyMe",
						"recommendation",
						"stakes",
					] as const) {
						if (typeof human[field] === "string")
							human[field] = formatIsoCardDates(human[field], {
								timeZone: "UTC",
							});
					}
					if (human.actionLabels)
						human.actionLabels = Object.fromEntries(
							Object.entries(human.actionLabels).map(([id, label]) => [
								id,
								formatIsoCardDates(label, { timeZone: "UTC" }),
							]),
						);
					const failures = trimFaceCopy(human, faceDecision, readerLanguage);
					const checked =
						DecisionCardPresentationSchema.options[1].safeParse(human);
					if (!checked.success || failures.length) {
						reject(
							"invalid_copy:human_date_limits",
							copyRepairFeedback(
								human,
								failures,
								checked.success ? undefined : checked.error.issues,
							),
						);
						continue;
					}
					return {
						...human,
						model: modelRef,
						generatedAt: new Date().toISOString(),
					};
				}
				const fields = parsed.error.issues
					.map((issue) =>
						issue.code === "unrecognized_keys"
							? `unknown_field:${issue.keys.join("|")}`
							: issue.path.join(".") || issue.code,
					)
					.join(",");
				reject(
					`invalid_copy:${fields}`,
					copyRepairFeedback(draft, fields.split(","), parsed.error.issues),
				);
			}
			if (rejected) {
				onFailure?.(rejected.reason);
				repair = rejected.feedback;
			}
		} catch {
			onFailure?.("invalid_copy:json");
			repair =
				"The previous answer was not valid JSON. Return only the complete JSON object required by the schema.";
		}
	}
	return null;
}
