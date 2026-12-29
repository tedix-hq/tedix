import type { useDecisionCardMetadata } from "@/components/decision-card-metadata";
import type {
	DecisionCardAction,
	DecisionCardKind,
} from "@/components/decision-card-types";
import {
	withoutIfYes,
	yesNoAnswerLabel,
} from "@/components/decision-card-labels";
import { plainDecisionText } from "@/lib/plain-decision-text";
import { decisionText } from "@/shared/os-copy-decisions";
import {
	decisionCardActionLabel,
	recommendationLean,
} from "@tedix/api-contract/utils/decision-card-copy";

export function decisionCardActionPresentation({
	kind,
	actions,
	editAction,
	hasSuggestedAnswers,
	initialAnswer,
	answer,
	editing,
	saved,
	face,
	faceState,
	heading,
	askerInText,
	compact,
	decideMode,
}: Pick<
	ReturnType<typeof useDecisionCardMetadata>,
	"face" | "faceState" | "heading" | "askerInText" | "compact" | "decideMode"
> & {
	kind: DecisionCardKind;
	actions: readonly DecisionCardAction[];
	editAction?: DecisionCardAction;
	hasSuggestedAnswers: boolean;
	initialAnswer: string;
	answer: string;
	editing: boolean;
	saved: boolean;
}) {
	const answerAction = actions.find(
		(action) => action.intent === "approve" && !action.disabled,
	);
	// Before a summary is written, the asker's own closed question still gets Yes/No.
	const askFace =
		face ?? (faceState && heading.endsWith("?") ? { title: heading } : null);
	const yesNoLabel =
		kind === "question" &&
		askFace &&
		answerAction &&
		!hasSuggestedAnswers &&
		!initialAnswer.trim()
			? yesNoAnswerLabel(askFace, answerAction)
			: null;
	const typedAnswer = answer.trim();
	const yesNo = Boolean(yesNoLabel) && !typedAnswer;
	// Several real alternatives stay as they are; each one is an outcome.
	const optionCount = actions.filter(
		(action) => !["reject", "later", "delegate"].includes(action.intent ?? ""),
	).length;
	const outcomeRow = !!faceState && optionCount <= 1;
	const delegateAction = actions.find(
		(action) => action.intent === "delegate" && !action.disabled,
	);
	const unknown =
		(face && "effectStatus" in face && face.effectStatus === "unknown") ||
		actions.some((action) => action.unknownEffect);
	const recommendedIntent =
		!unknown && face && "recommendedIntent" in face
			? face.recommendedIntent
			: undefined;
	const recommended = recommendedIntent
		? actions.find(
				(action) => action.intent === recommendedIntent && !action.disabled,
			)
		: undefined;
	const sourceRecommendations = unknown
		? []
		: actions.filter((action) => action.recommended);
	const displayRecommended =
		sourceRecommendations.length === 1 ? sourceRecommendations[0] : recommended;
	const suggested = decideMode === "suggest" ? recommended : undefined;
	const actionLabel = (action: DecisionCardAction) =>
		decisionCardActionLabel(
			face,
			action.id,
			action.intent,
			action.intent === "reject" && action.label === "No / Not needed"
				? decisionText("Decline")
				: action.intent === "later" && outcomeRow
					? decisionText("Not now")
					: action.intent === "delegate" && outcomeRow
						? decisionText("Decide for me")
						: action.label,
		);
	const approve = editing && editAction ? editAction : answerAction;
	const reject = actions.find((action) => action.intent === "reject");
	// "Wait — …" fills no button, so Yes never sits highlighted beside advice not to say yes.
	const lean =
		recommendedIntent ??
		recommendationLean(
			face && "recommendation" in face ? face.recommendation : null,
		);
	const primaryOption =
		displayRecommended ??
		approve ??
		actions.find((action) => action.primary && !action.disabled);
	const highlighted = unknown
		? undefined
		: (suggested ??
			(lean === "reject"
				? reject
				: lean === "later"
					? undefined
					: primaryOption));
	const buttonLabel = (action: DecisionCardAction) => {
		if (yesNoLabel && action === answerAction)
			return typedAnswer
				? decisionText("Send answer")
				: yesNoLabel === decisionText("Yes")
					? decisionText("Answer yes")
					: decisionText(yesNoLabel);
		const label = actionLabel(action);
		return action.intent === "approve" && /^(yes|sí)$/i.test(label)
			? decisionText(kind === "approval" ? "Approve request" : "Answer yes")
			: decisionText(label);
	};
	const effectOf = (action: DecisionCardAction) =>
		action.description
			? plainDecisionText(action.description)
			: action.intent === "approve" &&
				  kind === "question" &&
				  (!face || typedAnswer)
				? decisionText(`Sends your answer to ${askerInText}.`)
				: action.intent === "approve" && face
					? plainDecisionText(withoutIfYes(face.body))
					: undefined;
	const showReplyEffects =
		kind === "question" &&
		actions.some((action) => action.intent === "reject" && action.description);
	const outcomes: [string, string, string?][] =
		(face ||
			actions.some((action) => action.description) ||
			(!faceState && kind === "question")) &&
		(!compact || showReplyEffects) &&
		!saved
			? actions.flatMap((action): [string, string, string][] => {
					const effect =
						!action.disabled &&
						action.intent !== "delegate" &&
						action.intent !== "later"
							? effectOf(action)
							: undefined;
					if (!effect) return [];
					const label = buttonLabel(action);
					return effect !== label ? [[label, effect, action.id]] : [];
				})
			: [];
	return {
		askFace,
		yesNoLabel,
		yesNo,
		approve,
		reject,
		delegateAction,
		recommended,
		displayRecommended,
		suggested,
		highlighted,
		outcomeRow,
		multiOption: !outcomeRow && optionCount > 1,
		actionLabel,
		buttonLabel,
		outcomes,
		showReplyEffects,
	};
}
