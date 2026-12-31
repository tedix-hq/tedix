import {
	useContext,
	useRef,
	type ContextType,
	type Dispatch,
	type RefObject,
	type SetStateAction,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";
import {
	CARD_SECRET_MESSAGE,
	containsCardSecret,
} from "@tedix/api-contract/utils/card-secrets";
import { decisionLearningKey } from "@/lib/decision-deck";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { plainDecisionText } from "@/lib/plain-decision-text";
import { toast } from "@/components/kumo/toast";
import type { AnswerTarget, UnsavedAnswer } from "@/lib/unsaved-answers";
import { decisionText } from "@/shared/os-copy-decisions";
import {
	decisionSubmissionBody,
	decisionSubmissionFeedback,
	saveDecisionCardRevision,
} from "@/components/decision-card-mutations";
import type { CardRevisionTarget } from "@/components/card-revision-panel";
import type { DecisionAttentionContext } from "@/components/decision-attention-context";
import type { DeckDraftContext } from "@/components/deck-presentation-context";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import type { useDecisionMotion } from "@/components/use-decision-motion";
import type {
	DecisionCardAction,
	DecisionCardFeedback,
	DecisionCardKind,
} from "@/components/decision-card-types";

export type SubmitStatus =
	| "saved"
	| "confirming"
	| "unavailable"
	| "unchanged"
	| "invalid"
	| "empty"
	| "failed";

/**
 * A stale-card refusal the person can recover from: the linked task has a
 * newer note. Answering again with its time binds the answer to that version.
 */
function staleDecisionChange(
	cause: unknown,
): { through: string; note?: string } | null {
	if (orpcErrorCode(cause) !== "CONFLICT") return null;
	const data = (cause as { data?: unknown }).data;
	if (!data || typeof data !== "object") return null;
	const { reason, reviewedChangesThrough, note } = data as Record<
		string,
		unknown
	>;
	return reason === "newer_comment" &&
		typeof reviewedChangesThrough === "string"
		? {
				through: reviewedChangesThrough,
				...(typeof note === "string" ? { note } : {}),
			}
		: null;
}

/** Plain-English failure text for a decision write, with the next step. */
function decisionFailureText(cause: unknown): string {
	// A step the person can take on the card (such as allowing access) is not
	// a failed save or a connection problem.
	if (cause instanceof Error && cause.name === "DecisionStepRequired")
		return cause.message;
	const code = orpcErrorCode(cause);
	if (code === "FORBIDDEN" || code === "UNAUTHORIZED")
		return decisionText(
			"You don't have permission to make this decision. Ask the owner of the originating Work or an organization admin for access.",
		);
	// Server reasons can quote agent notes; the person sees the first sentence.
	const reason = plainDecisionText(errorMessage(cause, ""))
		.split(/(?<=[.!?])\s/)[0]!
		.slice(0, 200);
	const next =
		code === "CONFLICT"
			? "This card changed since you opened it. Review the latest version and decide again."
			: "Check your connection and try again.";
	return [
		decisionText("Your decision was not saved."),
		reason &&
		reason !== code &&
		!/^(conflict|internal server error)$/i.test(reason)
			? reason.replace(/\.?$/, ".")
			: "",
		decisionText(next),
	]
		.filter(Boolean)
		.join(" ");
}

export const SUBMIT_REFUSALS: Record<
	Exclude<SubmitStatus, "saved" | "confirming">,
	string
> = {
	unavailable: "The card is saving, closed or this option is unavailable.",
	unchanged: "The draft has no changes to save.",
	invalid: "The card refused this answer; its message explains why.",
	empty: "Fill the answer first.",
	failed: "The decision could not be saved; the card shows the error.",
};

/** A newer note stopped the answer; the card shows it above its answers. */
export interface StaleDecision {
	/** Absent when the question itself changed: the old answer no longer fits. */
	through?: string;
	note?: string;
	/** The refused answer, offered again only when all of it is still here. */
	action?: DecisionCardAction;
	body?: string;
	reason?: string;
}

export function useDecisionSubmit({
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
	target,
	setUnsaved,
	setConfirmation,
	setError,
	setSaving,
	setSaved,
	setEditing,
	setReasonsOpen,
}: {
	kind: DecisionCardKind;
	body: string;
	draft: string;
	answer: string;
	feedback: string;
	hasEdits: boolean;
	initialAnswer: string;
	yesNo: boolean;
	askFace: { title: string } | null;
	secureConnection: boolean;
	busy: boolean;
	stale: StaleDecision | null;
	reasons: readonly string[];
	editAction?: DecisionCardAction;
	feedbackAction?: DecisionCardAction;
	section: RefObject<HTMLElement | null>;
	motion: ReturnType<typeof useDecisionMotion>;
	shownAt: RefObject<number>;
	detailsOpened: RefObject<boolean>;
	revision?: CardRevisionTarget;
	attention: ContextType<typeof DecisionAttentionContext>;
	deckDraftRef: RefObject<ContextType<typeof DeckDraftContext>>;
	onDecision: (feedback: DecisionCardFeedback) => Promise<unknown>;
	onNext?: () => void;
	onDecisionSettled?: () => void;
	target?: AnswerTarget;
	setUnsaved: (value: UnsavedAnswer | null) => void;
	setConfirmation: (action: DecisionCardAction | null) => void;
	/** Also clears the reason an earlier answer was not saved. */
	setError: (message: string) => void;
	setSaving: Dispatch<SetStateAction<boolean>>;
	setSaved: Dispatch<SetStateAction<boolean>>;
	setEditing: Dispatch<SetStateAction<boolean>>;
	setReasonsOpen: Dispatch<SetStateAction<boolean>>;
}) {
	const optimistic = useContext(OptimisticDeckDecisionContext);
	const queryClient = useContext(QueryClientContext);
	const inFlight = useRef(false);
	const submit = async (
		action: DecisionCardAction,
		reason?: string,
		confirmed = false,
		reviewedThrough?: string,
	): Promise<SubmitStatus> => {
		// The newer note is on screen: the next answer, from any control, is
		// made against it. Anything newer than it still blocks the answer.
		const reviewedChangesThrough = reviewedThrough ?? stale?.through;
		if (
			busy ||
			action.disabled ||
			inFlight.current ||
			(confirmed && action.confirmDisabled)
		)
			return "unavailable";
		if (action.id === editAction?.id && draft === body && !hasEdits)
			return "unchanged";
		if (action.confirm && !confirmed) {
			setError("");
			setConfirmation(action);
			return "confirming";
		}
		const finalBody =
			decisionSubmissionBody({
				action,
				kind,
				yesNo,
				askFace,
				answer,
				draft,
			}) || (reviewedThrough && stale?.body ? stale.body : "");
		if (containsCardSecret([finalBody, feedback, reason])) {
			setError(CARD_SECRET_MESSAGE);
			return "invalid";
		}
		if (secureConnection) {
			setError("Use connection settings to update credentials.");
			return "invalid";
		}
		if (
			kind === "question" &&
			action.intent !== "reject" &&
			!finalBody &&
			action.id !== feedbackAction?.id
		)
			return "empty";
		inFlight.current = true;
		setSaving(true);
		setError("");
		const revisionEdit = action.id === editAction?.id;
		const departure =
			!revisionEdit && !optimistic && section.current?.closest(".fd-deck")
				? motion.exit(action.intent)
				: undefined;
		try {
			const decidedAt = Date.now();
			const readDetails = detailsOpened.current;
			const elapsedMs = Math.max(
				0,
				Math.round(performance.now() - shownAt.current),
			);
			const write = async () => {
				if (revisionEdit && revision && kind !== "outbound")
					return saveDecisionCardRevision(revision, finalBody, queryClient);
				return onDecision(
					decisionSubmissionFeedback({
						action,
						kind,
						body,
						draft,
						finalBody,
						feedback,
						editAction,
						feedbackAction,
						reason,
						reviewedChangesThrough,
					}),
				);
			};
			const result = await (optimistic && !revisionEdit
				? optimistic(write, {
						// Without a target, a card that left the deck forgets the error.
						errorShownInline: confirmed || Boolean(target),
						untilSaved: confirmed,
						answer: { id: action.id, label: action.label },
					})
				: write());
			if (revisionEdit) {
				setEditing(false);
				toast.success("Version saved for review");
				return "saved";
			}
			attention?.({
				learningClientEventId: decisionLearningKey(result),
				action: action.id,
				intent: action.id === editAction?.id ? "change" : action.intent,
				signal:
					action.intent === "reject"
						? "rejected"
						: draft !== body ||
							  hasEdits ||
							  (kind === "question" &&
									Boolean(initialAnswer) &&
									answer.trim() !== initialAnswer.trim())
							? "edited"
							: "accepted",
				elapsedMs,
				decidedAt,
				detailsOpened: readDetails,
			});
			setConfirmation(null);
			setUnsaved(null);
			deckDraftRef.current?.clear(deckDraftRef.current.key);
			if (!optimistic) toast.success(decisionText("Decision saved"));
			await departure;
			setSaved(true);
			if (!optimistic) onNext?.();
			return "saved";
		} catch (cause) {
			motion.cancelExit();
			const change = staleDecisionChange(cause);
			// The same refusal again means newer changes: show them, never loop.
			const reviewable = change && change.through !== reviewedChangesThrough;
			if (reviewable) setConfirmation(null);
			// Kept outside the card, which may have left the screen by now.
			setUnsaved({
				target,
				at: Date.now(),
				...(reviewable ? change : { message: decisionFailureText(cause) }),
				actionId: action.id,
				body: finalBody,
				reason,
				hasEdits,
				draft: { answer, draft, feedback },
			});
			return "failed";
		} finally {
			inFlight.current = false;
			setSaving(false);
			onDecisionSettled?.();
		}
	};

	const choose = (action: DecisionCardAction | undefined) => {
		if (!action || action.disabled || busy) return;
		const asksReason = reasons.length > 0 && action.intent === "reject";
		// A card that is about to unmount never paints its press animation.
		if (
			(!optimistic ||
				action.confirm ||
				asksReason ||
				action.id === editAction?.id) &&
			section.current?.closest(".fd-deck")
		)
			motion.pulse();
		if (asksReason) setReasonsOpen(true);
		else void submit(action);
	};
	return { submit, choose };
}
