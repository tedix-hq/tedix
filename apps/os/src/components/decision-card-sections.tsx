import type {
	ContextType,
	Dispatch,
	ReactNode,
	RefObject,
	SetStateAction,
} from "react";
import type { formatCardPresentationDates } from "@/lib/format";
import type {
	WorkActorReference,
	WorkContributionSource,
} from "@tedix/api-contract/schemas/os-work-actor";
import type { CardRevisionTarget } from "@/components/card-revision-panel";
import type { DecisionRailContext } from "@/components/decision-rail-context";
import type { DecisionLearningContext } from "@/components/decision-learning-context";
import type {
	CardFaceContext,
	DeckHelpersContext,
} from "@/components/deck-presentation-context";
import type {
	DecisionCardAction,
	DecisionCardKind,
} from "@/components/decision-card-types";
import type {
	StaleDecision,
	SubmitStatus,
} from "@/components/use-decision-submit";

export interface DecisionCardView {
	kind: DecisionCardKind;
	title: string;
	/** The question as asked, when the headline names its task instead. */
	originalQuestion?: string;
	body: string;
	agentDetails?: string;
	askedBy: string;
	asker: string;
	askerInText: string;
	actions: readonly DecisionCardAction[];
	editAction?: DecisionCardAction;
	feedbackAction?: DecisionCardAction;
	allowEdits: boolean;
	hasEdits: boolean;
	suggestedAnswers: readonly string[];
	citedSources: ReactNode;
	content: ReactNode;
	faceContent: ReactNode;
	editContent: ReactNode;
	why: ReactNode;
	deckNotice: ReactNode;
	deckHelpers: ContextType<typeof DeckHelpersContext>;
	rail: ContextType<typeof DecisionRailContext>;
	learnedWhy: ContextType<typeof DecisionLearningContext>;
	faceState: ContextType<typeof CardFaceContext>;
	face: ReturnType<typeof formatCardPresentationDates> | null;
	revision?: CardRevisionTarget;
	secureConnection: boolean;
	disabled: boolean;
	pending: boolean;
	busy: boolean;
	saving: boolean;
	saved: boolean;
	painted: boolean;
	section: RefObject<HTMLElement | null>;
	footer: RefObject<HTMLDivElement | null>;
	submittingActor?: WorkActorReference;
	contributionSource?: WorkContributionSource;
	identifiers: readonly string[];
	stale: StaleDecision | null;
	draft: string;
	setDraft: Dispatch<SetStateAction<string>>;
	editing: boolean;
	setEditing: Dispatch<SetStateAction<boolean>>;
	revising: boolean;
	setRevising: Dispatch<SetStateAction<boolean>>;
	revisionsOpen: boolean;
	setRevisionsOpen: Dispatch<SetStateAction<boolean>>;
	changeRequest: number;
	setChangeRequest: Dispatch<SetStateAction<number>>;
	whyNow: string;
	due: string;
	stakes?: string;
	outcomes: [string, string, string?][];
	showReplyEffects: boolean;
	displayRecommended?: DecisionCardAction;
	autoAction?: DecisionCardAction;
	autoId: string | null;
	autoSeconds: number;
	setAutoStopped: Dispatch<SetStateAction<boolean>>;
	detailsOpen: boolean;
	setDetailsOpen: Dispatch<SetStateAction<boolean>>;
	actionLabel: (action: DecisionCardAction) => string;
	buttonLabel: (action: DecisionCardAction) => string;
	yesNoLabel: string | null;
	yesNo: boolean;
	answer: string;
	setAnswer: Dispatch<SetStateAction<string>>;
	approve?: DecisionCardAction;
	reject?: DecisionCardAction;
	submit: (
		action: DecisionCardAction,
		reason?: string,
		confirmed?: boolean,
		reviewedThrough?: string,
	) => Promise<SubmitStatus>;
	choose: (action: DecisionCardAction | undefined) => void;
	reasonsOpen: boolean;
	setReasonsOpen: Dispatch<SetStateAction<boolean>>;
	reasons: readonly string[];
	confirmation: DecisionCardAction | null;
	setConfirmation: (action: DecisionCardAction | null) => void;
	error: string;
	/** When the last answer was refused. */
	refusedAt?: number;
	feedbackOpen: boolean;
	setFeedbackOpen: Dispatch<SetStateAction<boolean>>;
	feedback: string;
	setFeedback: Dispatch<SetStateAction<string>>;
	staged?: DecisionCardAction;
	whyOpen: boolean;
	setWhyOpen: Dispatch<SetStateAction<boolean>>;
	whyTarget: HTMLDivElement | null;
	setWhyTarget: Dispatch<SetStateAction<HTMLDivElement | null>>;
	outcomeRow: boolean;
	multiOption: boolean;
	suggested?: DecisionCardAction;
	highlighted?: DecisionCardAction;
	stagedOptionId: string | null;
	delegateAction?: DecisionCardAction;
	recommended?: DecisionCardAction;
}
