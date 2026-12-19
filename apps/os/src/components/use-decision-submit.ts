import {
	useRef,
	type ContextType,
	type Dispatch,
	type RefObject,
	type SetStateAction,
} from "react";
import type { QueryClientContext } from "@tanstack/react-query";
import {
	CARD_SECRET_MESSAGE,
	containsCardSecret,
} from "@tedix/api-contract/utils/card-secrets";
import { decisionLearningKey } from "@/lib/decision-deck";
import { errorMessage, orpcErrorCode } from "@/lib/orpc-error";
import { plainDecisionText } from "@/lib/plain-decision-text";
import { toast } from "@/components/kumo/toast";
import { decisionText } from "@/shared/os-copy-decisions";
import type { CardRevisionTarget } from "@/components/card-revision-panel";
import type { DecisionAttentionContext } from "@/components/decision-attention-context";
import type { DeckDraftContext } from "@/components/deck-presentation-context";
import type { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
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

export interface StaleDecision {
	through: string;
	note?: string;
	action: DecisionCardAction;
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
	staleThrough,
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
	staleThrough?: string;
	reasons: readonly string[];
	editAction?: DecisionCardAction;
	feedbackAction?: DecisionCardAction;
	section: RefObject<HTMLElement | null>;
	motion: ReturnType<typeof useDecisionMotion>;
	shownAt: RefObject<number>;
	detailsOpened: RefObject<boolean>;
	revision?: CardRevisionTarget;
	attention: ContextType<typeof DecisionAttentionContext>;
	optimistic: ContextType<typeof OptimisticDeckDecisionContext>;
	queryClient: ContextType<typeof QueryClientContext>;
	deckDraftRef: RefObject<ContextType<typeof DeckDraftContext>>;
	onDecision: (feedback: DecisionCardFeedback) => Promise<unknown>;
	onNext?: () => void;
	onDecisionSettled?: () => void;
	setStale: Dispatch<SetStateAction<StaleDecision | null>>;
	setConfirmation: (action: DecisionCardAction | null) => void;
	setError: Dispatch<SetStateAction<string>>;
	setSaving: Dispatch<SetStateAction<boolean>>;
	setSaved: Dispatch<SetStateAction<boolean>>;
	setEditing: Dispatch<SetStateAction<boolean>>;
	setReasonsOpen: Dispatch<SetStateAction<boolean>>;
}) {
	const inFlight = useRef(false);
	const submit = async (
		action: DecisionCardAction,
		reason?: string,
		confirmed = false,
		reviewedThrough?: string,
	): Promise<SubmitStatus> => {
		// The newer note is on screen: the next answer, from any control, is
		// made against it. Anything newer than it still blocks the answer.
		const reviewedChangesThrough = reviewedThrough ?? staleThrough;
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
			action.intent === "reject"
				? action.label
				: kind === "question"
					? yesNo && askFace
						? `${decisionText("Yes")}: ${askFace.title.replace(/\?+$/, "")}`
						: answer.trim()
					: draft.trim();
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
				if (revisionEdit && revision && kind !== "outbound") {
					const { osApi } = await import("@/lib/api");
					const { osQuery } = await import("@/lib/os-query-options");
					const history = await osApi.workInteractions.cardHistory({
						requestId: revision.requestId,
					});
					const result = await osApi.workInteractions.reviseCard({
						requestId: revision.requestId,
						expectedRequestVersion: revision.version,
						expectedRevision: history.revisions.at(-1)?.revision ?? 0,
						body: finalBody,
					});
					await queryClient?.invalidateQueries({
						queryKey: osQuery.workInteractions.key(),
					});
					return result;
				}
				return onDecision({
					action: action.id,
					signal:
						action.id === editAction?.id
							? "edited"
							: action.id === feedbackAction?.id
								? "free-text"
								: reason
									? "reason"
									: action.intent === "reject"
										? "rejected"
										: draft !== body
											? "edited"
											: feedback.trim()
												? "free-text"
												: kind === "question"
													? "answer"
													: "approve-as-is",
					body: finalBody || action.label,
					...(draft !== body ? { originalBody: body } : {}),
					...(reason ? { reason } : {}),
					...(feedback.trim() ? { feedback: feedback.trim() } : {}),
					...(reviewedChangesThrough ? { reviewedChangesThrough } : {}),
				});
			};
			const result = await (optimistic && !revisionEdit
				? optimistic(write, { errorShownInline: true, untilSaved: confirmed })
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
			setStale(null);
			deckDraftRef.current?.clear(deckDraftRef.current.key);
			toast.success(decisionText("Decision saved"));
			await departure;
			setSaved(true);
			if (!optimistic) onNext?.();
			return "saved";
		} catch (cause) {
			motion.cancelExit();
			const change = staleDecisionChange(cause);
			// The same refusal again means newer changes: show them, never loop.
			if (change && change.through !== reviewedChangesThrough) {
				setConfirmation(null);
				setStale({ ...change, action, reason });
				setError("");
			} else {
				setStale(null);
				setError(decisionFailureText(cause));
			}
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
