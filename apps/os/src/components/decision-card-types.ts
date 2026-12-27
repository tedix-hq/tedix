import type { ReactNode } from "react";
import type {
	WorkActorReference,
	WorkContributionSource,
} from "@tedix/api-contract/schemas/os-work-actor";
import type { AnswerTarget } from "@/lib/unsaved-answers";
import type { CardRevisionTarget } from "@/components/card-revision-panel";

export type DecisionCardKind =
	| "outbound"
	| "proposal"
	| "question"
	| "approval"
	| "decision"
	| "adr";

export interface DecisionCardAction {
	id: string;
	label: string;
	intent?: "approve" | "reject" | "delegate" | "later";
	primary?: boolean;
	recommended?: boolean;
	unknownEffect?: boolean;
	confirm?: string;
	confirmContent?: ReactNode;
	confirmDisabled?: boolean;
	disabled?: boolean;
	description?: string;
	/**
	 * Choosing this answer does something beyond saving it: it restarts,
	 * reassigns, closes, completes or takes over a task, or sends something.
	 * A card with such an answer always waits for a person.
	 */
	acts?: boolean;
}

export interface DecisionCardFeedback {
	action: string;
	signal:
		| "approve-as-is"
		| "edited"
		| "reason"
		| "free-text"
		| "rejected"
		| "answer";
	body: string;
	originalBody?: string;
	reason?: string;
	feedback?: string;
	/** Set on the retry after a stale-card refusal: answer against the newer note. */
	reviewedChangesThrough?: string;
}

export interface WorkDecisionCardProps {
	kind: DecisionCardKind;
	title: string;
	pageTitle?: string;
	askedBy: string;
	actor?: WorkActorReference;
	/** Displayed asker when the authenticated submitter only carries the request. */
	askerActor?: WorkActorReference;
	source?: WorkContributionSource;
	at?: string;
	why?: ReactNode;
	body?: string;
	/** The asker's full text, shown only under "Details for agents". */
	agentDetails?: string;
	content?: ReactNode;
	/** Shown on the card face, not behind Context: fields the answer needs. */
	faceContent?: ReactNode;
	citedSources?: ReactNode;
	actions?: readonly DecisionCardAction[];
	feedbackAction?: DecisionCardAction;
	editAction?: DecisionCardAction;
	allowEdits?: boolean;
	editContent?: ReactNode;
	hasEdits?: boolean;
	suggestedAnswers?: readonly string[];
	initialAnswer?: string;
	revisionTarget?: CardRevisionTarget;
	/** Keeps a refused answer with its question after the card leaves the screen. */
	answerTarget?: AnswerTarget;
	connectionSettings?: boolean;
	/** One-tap reasons a reject asks for; outbound cards always ask. */
	rejectReasons?: readonly string[];
	pending?: boolean;
	disabled?: boolean;
	autoFocus?: boolean;
	onDecision: (feedback: DecisionCardFeedback) => Promise<unknown>;
	onDecisionSettled?: () => void;
	onNext?: () => void;
	onPrevious?: () => void;
}
