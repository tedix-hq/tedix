import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import {
	checkDecisionCardCopy,
	recommendationIssues,
	unsupportedCopyFacts,
	withoutListPrefix,
} from "@tedix/api-contract/utils/decision-card-copy-validation";
import {
	formatIsoCardDates,
	hasRelativeCardDates,
} from "@tedix/api-contract/utils/decision-card-dates";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import { missingDecisionFaceFacts } from "./decision-card-face-facts";
import {
	absoluteFaceDates,
	sourceFaceDates,
	faceWordingCandidates,
	plainFaceLine,
	compactFaceLine,
	trimFaceCopy,
} from "./decision-card-face-trim";
import { shorterFields } from "./decision-card-face-wording";
import {
	copyRepairFeedback,
	type buildDecisionCardContext,
	type DecisionCardRequest,
} from "./decision-card-prompt";
import {
	NEXT_STEP_BODY,
	nextStepIssues,
	subjectIssues,
	subjectLine,
} from "./decision-card-subject";

const RECOMMENDATION_REPAIR =
	"Start recommendation with the recommended action, such as Yes, No or a verb like Record or Keep, then a short reason. A fact on its own is not a recommendation.";

export function validateDecisionCardDraft(
	wording: unknown,
	request: DecisionCardRequest,
	cardContext: ReturnType<typeof buildDecisionCardContext>,
	requireStory: boolean | undefined,
	isRepair: boolean,
) {
	const {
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
	} = cardContext;
	const writtenOn = request.createdAt ?? new Date().toISOString();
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
					sourceFaceDates(
						absoluteFaceDates(plainFaceLine(line, english), writtenOn),
						source,
					),
					english,
				);
			}
		}
		if (
			draft.actionLabels &&
			typeof draft.actionLabels === "object" &&
			!Array.isArray(draft.actionLabels)
		) {
			draft.actionLabels = Object.fromEntries(
				Object.entries(draft.actionLabels).map(([id, label]) => [
					id,
					typeof label === "string"
						? absoluteFaceDates(plainFaceLine(label, english), writtenOn)
						: label,
				]),
			);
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
		if (draft.effectStatus !== undefined) {
			// An unrecognized status must keep the unknown-effect human review boundary.
			draft.effectStatus =
				typeof draft.effectStatus === "string" &&
				draft.effectStatus.trim().toLowerCase() === "known"
					? "known"
					: "unknown";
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
				draft.recommendation = action.charAt(0).toUpperCase() + action.slice(1);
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
			const issues = trimFaceCopy(parsed.data, faceDecision, readerLanguage);
			if (requireStory) {
				if (!parsed.data.story) issues.push("story");
				if (!parsed.data.whyMe) issues.push("why_me");
			}
			const recommendation = recommendationIssues(parsed.data, readerLanguage);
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
					writtenOn: writtenOn.slice(0, 10),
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
			if (!isRepair) continue;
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
			return { card: human };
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
	return { rejected };
}
