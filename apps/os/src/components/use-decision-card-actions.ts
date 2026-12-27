import { DeckDraftContext } from "@/components/deck-presentation-context";
import type { DecisionRailContext } from "@/components/decision-rail-context";
import type { useDecisionCardMetadata } from "@/components/decision-card-metadata";
import { decisionCardActionPresentation } from "@/components/decision-card-action-presentation";
import type {
	DecisionCardAction,
	WorkDecisionCardProps,
} from "@/components/decision-card-types";
import { DecisionAttentionContext } from "@/components/decision-attention-context";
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
import { useDecisionMotion } from "@/components/use-decision-motion";
import {
	SUBMIT_REFUSALS,
	type StaleDecision,
	useDecisionSubmit,
} from "@/components/use-decision-submit";
import { useUnsavedAnswer } from "@/lib/unsaved-answers";
import { useDecisionGestures } from "@/components/use-decision-gestures";
import { useDecisionExposure } from "@/components/use-decision-exposure";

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
		answerTarget,
		rejectReasons,
		pending = false,
		disabled = false,
		onDecision,
		onDecisionSettled,
		onNext,
		onPrevious,
	}: WorkDecisionCardProps,
	metadata: ReturnType<typeof useDecisionCardMetadata>,
	rail: ContextType<typeof DecisionRailContext>,
) {
	const { faceState, secureConnection, decideMode } = metadata;
	const [changeRequest, setChangeRequest] = useState(0);
	const attention = useContext(DecisionAttentionContext);
	const motion = useDecisionMotion();
	const section = motion.surface;
	const { shownAt, detailsOpened, onClickCapture } = useDecisionExposure({
		attention,
		section,
	});
	const deckDraft = useContext(DeckDraftContext);
	const deckDraftRef = useRef(deckDraft);
	deckDraftRef.current = deckDraft;
	const target = answerTarget ?? deckDraft?.target;
	const [unsaved, setUnsaved] = useUnsavedAnswer(target);
	// After an edit to the question, the refused answer no longer fits it.
	const sameQuestion = unsaved?.target?.version === target?.version;
	const savedDraft = useRef(
		(deckDraft ? deckDraft.read(deckDraft.key) : undefined) ??
			(sameQuestion ? unsaved?.draft : undefined),
	).current;
	const refusedAction = [...actions, editAction, feedbackAction].find(
		(action) => action && action.id === unsaved?.actionId,
	);
	const stale: StaleDecision | null = unsaved?.through
		? {
				through: sameQuestion ? unsaved.through : undefined,
				note: unsaved.note,
				action:
					sameQuestion && (hasEdits || !unsaved.hasEdits)
						? refusedAction
						: undefined,
				body: unsaved.body,
				reason: unsaved.reason,
			}
		: null;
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
	const { askFace, ...presentation } = decisionCardActionPresentation({
		...metadata,
		kind,
		actions,
		editAction,
		hasSuggestedAnswers: suggestedAnswers.length > 0,
		initialAnswer,
		answer,
		editing,
		saved,
	});
	const { delegateAction, recommended, approve, reject, yesNo } = presentation;
	const decideAction = delegateAction ?? recommended;
	const [autoStopped, setAutoStopped] = useState(false);
	// "Auto when confident" only ever saves an answer. A card where any answer
	// acts on a task is never picked for the person, whatever the summary says.
	const autoAction =
		decideMode === "auto" &&
		!autoStopped &&
		!unsaved &&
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
		stale,
		target,
		setUnsaved,
		reasons,
		editAction,
		feedbackAction,
		section,
		motion,
		shownAt,
		detailsOpened,
		revision,
		attention,
		deckDraftRef,
		onDecision,
		onNext,
		onDecisionSettled,
		setConfirmation,
		setError: (message) => {
			setError(message);
			if (unsaved?.message) setUnsaved(null);
		},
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
	const controls = {
		...presentation,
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
		autoAction,
		autoId,
		autoSeconds,
		setAutoStopped,
		answer,
		setAnswer,
		submit,
		choose,
		reasonsOpen,
		setReasonsOpen,
		reasons,
		confirmation,
		setConfirmation,
		error: error || (unsaved?.message ?? ""),
		refusedAt: unsaved?.at,
		feedbackOpen,
		setFeedbackOpen,
		feedback,
		setFeedback,
		staged,
		whyOpen,
		setWhyOpen,
		stagedOptionId,
	};
	return { controls, motion, gestures, onClickCapture };
}
