import type {
	PendingRule,
	ReviewCard,
} from "@tedix/api-contract/utils/card-review-sheet";

export type CardReviewActionResult =
	| { ok: true; result?: string }
	| { ok: false; error: string; needsAccess?: true };

/** The live app state and button callbacks the tools act through. */
export interface CardReviewController {
	loading: boolean;
	card: ReviewCard | null;
	/** Rule text by id for the current card's source. */
	ruleText: ReadonlyMap<string, string> | undefined;
	doIt: "approve" | "copy_and_open" | "run_skill" | null;
	/** The open card's Do it label, or null when the card has no action. */
	doItLabel: string | null;
	reasonChips: { useful: readonly string[]; notUseful: readonly string[] };
	channel: string | null;
	channels: readonly string[];
	left: number;
	total: number;
	undoLabel: string | null;
	pendingRules: readonly PendingRule[];
	setVerdict(input: {
		verdict: "useful" | "not_useful" | "do_it";
		chips: string[];
		note: string;
	}): Promise<CardReviewActionResult>;
	/** The open card has a draft its source's writing skill can rewrite. */
	canRequestChanges: boolean;
	requestChanges(instruction: string): Promise<CardReviewActionResult>;
	snooze(): CardReviewActionResult;
	skip(): CardReviewActionResult;
	undo(): Promise<CardReviewActionResult>;
	setChannel(channel: string | null): void;
	decideRule(
		ruleKey: string,
		status: "accepted" | "rejected",
	): Promise<CardReviewActionResult>;
}
