import { createContext, type ReactNode } from "react";
import type { DecisionCardPresentation } from "@tedix/api-contract/schemas/decision-card-presentation";
import type { AnswerTarget } from "@/lib/unsaved-answers";
import type { DecisionCardPreferences } from "@tedix/api-contract/schemas/user-settings";

/**
 * The written card face. Without a presentation the card shows the original
 * ask as it is: there is no waiting or error face.
 */
export const CardFaceContext = createContext<{
	presentation: DecisionCardPresentation | null;
	lastRelatedDecision?: {
		subject: string;
		body: string;
		decidedAt: string;
	} | null;
	confidence: number | null;
	dates?: readonly string[];
	now?: Date;
	timeZone?: string;
	/** The surrounding header already states the due date, so the strip omits it. */
	dueInHeader?: boolean;
	/** Decision class (or kind) that per-person card preferences are keyed by. */
	cardType?: string;
	preferences?: DecisionCardPreferences;
	onOpenSettings?: () => void;
} | null>(null);

/**
 * What the deck offers besides the answers: items for the card's "⋯" menu, and
 * what they open or report, shown above the answer row.
 */
export const DeckHelpersContext = createContext<{
	menu: ReactNode;
	panel: ReactNode;
} | null>(null);

export const DeckNoticeContext = createContext<ReactNode>(null);

export interface DeckCardDraft {
	answer?: string;
	draft?: string;
	editing?: boolean;
	feedback?: string;
	feedbackOpen?: boolean;
}

/** In-session unsaved card drafts so paging with Next/Previous never wipes typed input. */
export const DeckDraftContext = createContext<{
	key: string;
	/** The question on this card, so a refused answer is still there on return. */
	target?: AnswerTarget;
	read: (key: string) => DeckCardDraft | undefined;
	write: (key: string, value: DeckCardDraft | null) => void;
	clear: (key: string) => void;
} | null>(null);
