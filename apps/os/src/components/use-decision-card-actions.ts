import { DeckDraftContext } from "@/components/deck-presentation-context";
import type { DecisionRailContext } from "@/components/decision-context-rail";
import type { useDecisionCardMetadata } from "@/components/decision-card-metadata";
import type {
	DecisionCardAction,
	WorkDecisionCardProps,
} from "@/components/decision-card-types";
import { QueryClientContext } from "@tanstack/react-query";
import { DecisionAttentionContext } from "@/components/decision-attention-context";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import {
	DeckCardAgentContext,
	useAgentRegistration,
	type DeckCardAgentOutcome,
} from "@/lib/deck-card-agent";
import {
	useContext,
	useEffect,
	useRef,
	useState,
	type ContextType,
} from "react";
import { plainDecisionText } from "@/lib/plain-decision-text";
import { useDecisionMotion } from "@/components/use-decision-motion";
import { decisionText } from "@/shared/os-copy-decisions";
import {
	decisionCardActionLabel,
	recommendationLean,
} from "@tedix/api-contract/utils/decision-card-copy";
import {
	SUBMIT_REFUSALS,
	type StaleDecision,
	useDecisionSubmit,
} from "@/components/use-decision-submit";
import { useDecisionGestures } from "@/components/use-decision-gestures";
import { useDecisionExposure } from "@/components/use-decision-exposure";
import {
	withoutIfYes,
	yesNoAnswerLabel,
} from "@/components/decision-card-labels";

const OUTBOUND_REJECT_REASONS = [
	"wrong tone",
	"wrong facts",
	"not now",
	"don't send",
] as const;

/** "Decide for me" may pick on its own only when the writer is at least this sure. */
const AUTO_DECIDE_CONFIDENCE = 0.8;
const AUTO_DECIDE_SECONDS = 5;

export function useDecisionCardActions(
	{
		kind,
		why,
		body = "",
		actions = [],
		feedbackAction,
		editAction,
		allowEdits = true,
		hasEdits = false,
		suggestedAnswers = [],
		initialAnswer = "",
		revisionTarget: revision,
		rejectReasons,
		pending = false,
		disabled = false,
		onDecision,
		onDecisionSettled,
		onNext,
		onPrevious,
	}: WorkDecisionCardProps,
	{
		face,
		faceState,
		heading,
		askerInText,
		secureConnection,
		compact,
		decideMode,
	}: ReturnType<typeof useDecisionCardMetadata>,
	rail: ContextType<typeof DecisionRailContext>,
) {
	const [stale, setStale] = useState<StaleDecision | null>(null);
	const [changeRequest, setChangeRequest] = useState(0);
	const queryClient = useContext(QueryClientContext);
	const attention = useContext(DecisionAttentionContext);
	const optimistic = useContext(OptimisticDeckDecisionContext);
	const motion = useDecisionMotion();
	const section = motion.surface;
	const { shownAt, detailsOpened, onClickCapture } = useDecisionExposure({
		attention,
		section,
	});
	const deckDraft = useContext(DeckDraftContext);
	const deckDraftRef = useRef(deckDraft);
	deckDraftRef.current = deckDraft;
	const savedDraft = useRef(
		deckDraft ? deckDraft.read(deckDraft.key) : undefined,
	).current;
	const [editing, setEditing] = useState(savedDraft?.editing ?? false);
	const [whyOpen, setWhyOpen] = useState(false);
	const [draft, setDraft] = useState(savedDraft?.draft ?? body);
	const [revising, setRevising] = useState(false);
	const [revisionsOpen, setRevisionsOpen] = useState(false);
	useEffect(() => {
		if (!editing) setDraft(body);
	}, [body, editing]);
	const [answer, setAnswer] = useState(savedDraft?.answer ?? initialAnswer);
	const [feedbackOpen, setFeedbackOpen] = useState(
		savedDraft?.feedbackOpen ?? false,
	);
	const [feedback, setFeedback] = useState(savedDraft?.feedback ?? "");
	const [reasonsOpen, setReasonsOpen] = useState(false);
	const [confirmationId, setConfirmationId] = useState<string | null>(null);
	const confirmation =
		actions.find((action) => action.id === confirmationId) ?? null;
	const setConfirmation = (action: DecisionCardAction | null) =>
		setConfirmationId(action?.id ?? null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const [saved, setSaved] = useState(false);
	useEffect(() => {
		const store = deckDraftRef.current;
		if (!store) return;
		if (
			saved ||
			(answer === initialAnswer &&
				draft === body &&
				!editing &&
				feedback === "" &&
				!feedbackOpen)
		) {
			store.write(store.key, null);
			return;
		}
		store.write(store.key, {
			answer,
			draft,
			editing,
			feedback,
			feedbackOpen,
		});
	}, [
		answer,
		body,
		draft,
		editing,
		feedback,
		feedbackOpen,
		initialAnswer,
		saved,
	]);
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
		!suggestedAnswers.length &&
		!initialAnswer.trim()
			? yesNoAnswerLabel(askFace, answerAction)
			: null;
	// A yes/no question still takes a typed answer; typing one replaces "Yes".
	const yesNo = Boolean(yesNoLabel) && !answer.trim();
	// With a face the row names outcomes: do it, Change…, Not now, Decide for
	// me. Several real alternatives stay as they are; each one is an outcome.
	const outcomeRow =
		!!faceState &&
		actions.filter(
			(action) =>
				!["reject", "later", "delegate"].includes(action.intent ?? ""),
		).length <= 1;
	const delegateAction = actions.find(
		(action) => action.intent === "delegate" && !action.disabled,
	);
	const recommendedIntent =
		face && "recommendedIntent" in face ? face.recommendedIntent : undefined;
	const recommended = recommendedIntent
		? actions.find(
				(action) => action.intent === recommendedIntent && !action.disabled,
			)
		: undefined;
	const decideAction = delegateAction ?? recommended;
	const sourceRecommendations = actions.filter((action) => action.recommended);
	const displayRecommended =
		sourceRecommendations.length === 1 ? sourceRecommendations[0] : recommended;
	const suggested = decideMode === "suggest" ? recommended : undefined;
	// A decline keeps its outcome name; the old "No / Not needed" reads as "Decline".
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
	// In an outcome row a decline stays in view; on phones it moves to "⋯".
	const overflowActions = outcomeRow
		? actions.filter(
				(action) => action.intent === "reject" && action !== suggested,
			)
		: actions.filter(
				(action) =>
					action.intent === "later" ||
					(action.intent === "delegate" && !action.disabled && !rail),
			);
	const [autoStopped, setAutoStopped] = useState(false);
	// "Auto when confident" only ever saves an answer. A card where any answer
	// acts on a task is never picked for the person, whatever the summary says.
	const autoAction =
		decideMode === "auto" &&
		!autoStopped &&
		recommended &&
		!recommended.confirm &&
		!actions.some((action) => action.acts) &&
		kind !== "outbound" &&
		(faceState?.confidence ?? 0) >= AUTO_DECIDE_CONFIDENCE
			? recommended
			: undefined;
	const [autoSeconds, setAutoSeconds] = useState(AUTO_DECIDE_SECONDS);
	// A loading summary never blocks the decision: the headline and original
	// request are real now, so actions stay live until a choice is submitted.
	const busy = pending || saving || disabled || saved || revising;
	const approve =
		editing && editAction
			? editAction
			: actions.find(
					(action) => action.intent === "approve" && !action.disabled,
				);
	const reject = actions.find((action) => action.intent === "reject");
	// The filled button is the answer the recommendation gives. "Wait — …"
	// fills none, so Yes never sits highlighted beside advice not to say yes.
	const lean =
		recommendedIntent ??
		recommendationLean(
			face && "recommendation" in face ? face.recommendation : null,
		);
	const primaryOption =
		approve ??
		displayRecommended ??
		actions.find((action) => action.primary && !action.disabled);
	const highlighted =
		suggested ??
		(lean === "reject" ? reject : lean === "later" ? undefined : primaryOption);
	const multiOption =
		!outcomeRow &&
		actions.filter(
			(action) =>
				!["reject", "later", "delegate"].includes(action.intent ?? ""),
		).length > 1;
	const reasons = rejectReasons?.length
		? rejectReasons
		: kind === "outbound"
			? OUTBOUND_REJECT_REASONS
			: [];
	const { submit, choose } = useDecisionSubmit({
		kind,
		body,
		draft,
		answer,
		feedback,
		hasEdits,
		initialAnswer,
		yesNo,
		askFace,
		secureConnection,
		busy,
		staleThrough: stale?.through,
		reasons,
		editAction,
		feedbackAction,
		section,
		motion,
		shownAt,
		detailsOpened,
		revision,
		attention,
		optimistic,
		queryClient,
		deckDraftRef,
		onDecision,
		onNext,
		onDecisionSettled,
		setStale,
		setConfirmation,
		setError,
		setSaving,
		setSaved,
		setEditing,
		setReasonsOpen,
	});
	const gestures = useDecisionGestures({
		section,
		motion,
		busy,
		confirmation,
		why,
		rail,
		allowEdits,
		editAction,
		setEditing,
		setWhyOpen,
		decideAction,
		actions,
		onNext,
		onPrevious,
		approve,
		reject,
		choose,
	});
	// "Auto when confident": a visible countdown the person can stop, never a silent pick.
	const autoId = autoAction && !busy && !editing ? autoAction.id : null;
	useEffect(() => {
		if (!autoId) return;
		setAutoSeconds(AUTO_DECIDE_SECONDS);
		const timer = setInterval(
			() => setAutoSeconds((seconds) => Math.max(0, seconds - 1)),
			1000,
		);
		return () => clearInterval(timer);
	}, [autoId]);
	const chooseRef = useRef(choose);
	chooseRef.current = choose;
	useEffect(() => {
		if (autoId && autoSeconds === 0) {
			setAutoStopped(true);
			chooseRef.current(actions.find((action) => action.id === autoId));
		}
		// Fires once when the countdown reaches zero.
	}, [autoSeconds]);
	const [stagedOptionId, setStagedOptionId] = useState<string | null>(null);
	const staged = actions.find((action) => action.id === stagedOptionId);
	const agentField =
		kind === "question"
			? "answer"
			: allowEdits && editAction && !secureConnection
				? "draft"
				: null;
	const agentAction = (id: string) =>
		actions.find((action) => action.id === id) ??
		(editAction?.id === id ? editAction : undefined);
	const unknownOption = (id: string): DeckCardAgentOutcome => ({
		ok: false,
		error: `Unknown option "${id}". Options: ${actions.map((action) => action.id).join(", ")}.`,
	});
	const agentSlots = useContext(DeckCardAgentContext);
	useAgentRegistration(agentSlots?.card, {
		kind,
		field: agentField,
		value:
			agentField === "answer" ? answer : agentField === "draft" ? draft : "",
		suggestedAnswers,
		actions: [...actions, ...(editing && editAction ? [editAction] : [])].map(
			(action) => ({
				id: action.id,
				label: action.label,
				...(action.intent ? { intent: action.intent } : {}),
				needsConfirmation: Boolean(action.confirm),
				disabled: Boolean(action.disabled),
			}),
		),
		stagedOptionId,
		busy,
		fill(text) {
			if (busy) return { ok: false, error: "The card is saving or closed." };
			if (agentField === "answer") {
				// A typed answer replaces the yes/no "Yes: <title>" body.
				setAnswer(text);
			} else if (agentField === "draft") {
				setEditing(true);
				setDraft(text);
			} else
				return {
					ok: false,
					error: "This card has no answer or draft to fill.",
				};
			return { ok: true, status: "filled" };
		},
		stage(id) {
			const action = agentAction(id);
			if (!action) return unknownOption(id);
			if (action.disabled || busy)
				return { ok: false, error: `"${action.label}" is unavailable now.` };
			setStagedOptionId(action.id);
			return { ok: true, status: "staged" };
		},
		unstage() {
			setStagedOptionId(null);
		},
		async submit(id) {
			const action = agentAction(id);
			if (!action) return unknownOption(id);
			setStagedOptionId(null);
			const status = await submit(action);
			return status === "saved" || status === "confirming"
				? { ok: true, status }
				: {
						ok: false,
						error: SUBMIT_REFUSALS[status],
					};
		},
	});
	const buttonLabel = (action: DecisionCardAction) =>
		yesNoLabel && action === answerAction && answer.trim()
			? decisionText("Send answer")
			: yesNo && yesNoLabel && action === answerAction
				? yesNoLabel
				: actionLabel(action);
	const effectOf = (action: DecisionCardAction) =>
		action.description
			? plainDecisionText(action.description)
			: action.intent === "approve" &&
				  kind === "question" &&
				  (!face || answer.trim())
				? decisionText(`Sends your answer to ${askerInText}.`)
				: action.intent === "approve" && face
					? plainDecisionText(withoutIfYes(face.body))
					: undefined;
	const outcomes: [string, string, string?][] =
		(face ||
			actions.some((action) => action.description) ||
			(!faceState && kind === "question")) &&
		!compact &&
		!saved
			? actions.flatMap((action): [string, string, string][] => {
					const effect =
						!action.disabled && action.intent !== "delegate"
							? effectOf(action)
							: undefined;
					return effect && effect !== buttonLabel(action)
						? [[buttonLabel(action), effect, action.id]]
						: [];
				})
			: [];
	const controls = {
		body,
		actions,
		editAction,
		feedbackAction,
		allowEdits,
		hasEdits,
		suggestedAnswers,
		revision,
		disabled,
		pending,
		busy,
		saving,
		saved,
		section,
		stale,
		draft,
		setDraft,
		editing,
		setEditing,
		revising,
		setRevising,
		revisionsOpen,
		setRevisionsOpen,
		changeRequest,
		setChangeRequest,
		outcomes,
		displayRecommended,
		autoAction,
		autoId,
		autoSeconds,
		setAutoStopped,
		actionLabel,
		buttonLabel,
		yesNoLabel,
		yesNo,
		answer,
		setAnswer,
		approve,
		reject,
		submit,
		choose,
		reasonsOpen,
		setReasonsOpen,
		reasons,
		confirmation,
		setConfirmation,
		error,
		feedbackOpen,
		setFeedbackOpen,
		feedback,
		setFeedback,
		staged,
		whyOpen,
		setWhyOpen,
		outcomeRow,
		multiOption,
		overflowActions,
		suggested,
		highlighted,
		stagedOptionId,
		delegateAction,
		recommended,
	};
	return { controls, motion, gestures, onClickCapture };
}
