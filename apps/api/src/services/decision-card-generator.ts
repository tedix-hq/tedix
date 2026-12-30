import { decisionAnswerCopy } from "@tedix/api-contract/utils/decision-answer-copy";
import { laneHoldFace } from "@tedix/api-contract/utils/lane-hold-decision";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { checkDecisionCardCopy } from "@tedix/api-contract/utils/decision-card-copy-validation";
import type { BaseContext } from "../rpc/context";
import { readDraftPreferences } from "./decision-learning";
import {
	runDecisionCardCopyModel,
	type DecisionCardModelInput,
} from "./decision-card-copy-model";
import { validateDecisionCardDraft } from "./decision-card-draft";
import {
	buildDecisionCardContext,
	buildDecisionCardModelPrompt,
	copyRepairFeedback,
	type DecisionCardRequest,
} from "./decision-card-prompt";
import { cardReaderPreferences } from "./decision-card-reader-preferences";

/**
 * The writer sometimes puts a sentence or a code fence around its JSON object,
 * and a reply that reaches the output limit stops inside a field. A cut-off
 * reply keeps only its complete fields; validation still requires each one.
 */
function parseDraft(answer: string): unknown {
	const text = answer.replace(/^```(?:json)?\s*|\s*```$/g, "");
	try {
		return JSON.parse(text);
	} catch (error) {
		const start = text.indexOf("{");
		if (start < 0) throw error;
		const end = text.lastIndexOf("}");
		if (end > start) {
			try {
				return JSON.parse(text.slice(start, end + 1));
			} catch {
				// Try the complete fields below.
			}
		}
		const body = text.slice(start);
		for (
			let cut = body.lastIndexOf(",");
			cut > 0;
			cut = body.lastIndexOf(",", cut - 1)
		) {
			try {
				return JSON.parse(`${body.slice(0, cut)}}`);
			} catch {
				// A comma inside a value or nested object; try an earlier one.
			}
		}
		throw error;
	}
}

export async function generateDecisionCard(
	context: Pick<BaseContext, "db" | "env">,
	request: DecisionCardRequest,
	onFailure?: (reason: string) => void,
	// Context is always required; requireContext remains for existing callers.
	options?: {
		timeoutMs?: number;
		requireContext?: boolean;
		requireStory?: boolean;
		compactPrompt?: boolean;
		skipRepair?: boolean;
		// The deck passes the real response route separately from the writing source.
		answerRequest?: Parameters<typeof decisionAnswerCopy>[1] | null;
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
	const readerPreferences = await cardReaderPreferences(
		context.db,
		request.orgId,
		request.targetId,
	);
	if (containsCardSecret(readerPreferences)) {
		onFailure?.("unsafe_preferences");
		return null;
	}
	const cardContext = buildDecisionCardContext(
		request,
		preferences,
		readerPreferences,
		options?.compactPrompt,
	);
	let repair = "";
	const compact = Boolean(options?.compactPrompt && !cardContext.filing);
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
		const answer = await runDecisionCardCopyModel(context, cardContext.source, {
			orgId: request.orgId,
			onModelRef: (ref) => {
				modelRef = ref;
			},
			maxTokens: 900,
			timeoutMs,
			onFailure,
			onModelInput: options?.onModelInput,
			...buildDecisionCardModelPrompt(cardContext.filing, compact, repair),
		});
		if (!answer) return null;
		draftMs = Date.now() - startedAt;
		if (containsCardSecret(answer)) {
			onFailure?.("unsafe_copy");
			return null;
		}
		try {
			const wording = parseDraft(answer);
			if (containsCardSecret(wording)) {
				onFailure?.("unsafe_copy");
				return null;
			}
			const { card, rejected } = validateDecisionCardDraft(
				wording,
				request,
				cardContext,
				options?.requireStory,
				attempt > 0,
			);
			if (card) {
				const useWritingRequest =
					request.kind === "handoff" ||
					request.metadata.source === "work-run-block" ||
					card.effectStatus === "unknown" ||
					(request.kind === "question" &&
						card.effectStatus === "known" &&
						!request.metadata.decisionDeck);
				const answerRequest =
					options?.answerRequest === undefined
						? useWritingRequest
							? request
							: undefined
						: (options.answerRequest ?? undefined);
				const face = decisionAnswerCopy(
					card,
					cardContext.nextStep ? undefined : answerRequest,
				);
				if (options?.requireStory && face !== card) {
					const issues = checkDecisionCardCopy(face);
					if (issues.length) {
						onFailure?.(`invalid_copy:final_${issues.join(",")}`);
						repair = copyRepairFeedback(face, issues);
						continue;
					}
				}
				return {
					...face,
					model: modelRef,
					generatedAt: new Date().toISOString(),
				};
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
