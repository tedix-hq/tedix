import { useEffect, useState } from "react";
import type {
	OsReviewBatch,
	OsReviewFeedback,
} from "@tedix/api-contract/schemas/os-share-reviews";

export type Card = OsReviewBatch["cards"][number];
export type Decision = OsReviewFeedback["decision"];
export type Saved = {
	decision: Decision;
	reply: string;
	reason: string;
	revision: number;
	updatedAt: string | null;
};
export type SaveState =
	| "idle"
	| "saving"
	| "saved"
	| "conflict"
	| "newRound"
	| "error";
export type Draft = Saved & { save: SaveState; pending?: Saved };

// Plain-language reviewer choices. The stored values stay the contract enum;
// "ready" is a review opinion and never means anything was posted.
export const DECISIONS = [
	{ value: "needs_checking", label: "Not sure yet" },
	{ value: "edit", label: "Use with changes" },
	{ value: "ready", label: "Looks good" },
	{ value: "skip", label: "Skip" },
] as const satisfies readonly { value: Decision; label: string }[];
export const DECISION_LABEL = Object.fromEntries(
	DECISIONS.map((d) => [d.value, d.label]),
) as Record<Decision, string>;

export type Filter = "all" | "open" | "done";

/**
 * A card's rationale may open with a short verdict sentence ("Skip. …").
 * Showing it as its own badge keeps the recommendation visibly separate from
 * effort; the stored rationale is left untouched.
 */
export function splitRecommendation(relevance: string): {
	recommendation: string | null;
	rationale: string;
} {
	const match = /^\s*([A-Za-z][A-Za-z -]{1,30}?)\.\s+/.exec(relevance);
	if (!match || match[1]!.trim().split(/\s+/).length > 3)
		return { recommendation: null, rationale: relevance };
	return {
		recommendation: match[1]!.trim(),
		rationale: relevance.slice(match[0].length),
	};
}

export function recommendationVariant(label: string) {
	const value = label.toLowerCase();
	if (/\b(skip|avoid|reject)/.test(value)) return "error" as const;
	if (/deprioriti|later|low priority/.test(value)) return "warning" as const;
	if (/check|unclear|verify/.test(value)) return "info" as const;
	return "success" as const;
}

export const EFFORT_VARIANT = {
	low: "success",
	medium: "warning",
	high: "error",
} as const;

export function savedFrom(
	card: Card,
	feedback: OsReviewFeedback | undefined,
): Saved {
	return {
		decision: feedback?.decision ?? "needs_checking",
		reply: feedback?.editedReply ?? card.draft,
		reason: feedback?.reason ?? "",
		revision: feedback?.revision ?? 0,
		updatedAt: feedback?.updatedAt ?? null,
	};
}

export function isDirty(draft: Saved, saved: Saved) {
	return (
		draft.decision !== saved.decision ||
		draft.reply !== saved.reply ||
		draft.reason !== saved.reason
	);
}

/** Reviewed means a saved decision other than "not sure yet". */
export function isReviewed(saved: Saved) {
	return saved.revision > 0 && saved.decision !== "needs_checking";
}

/** The link moved on to a newer round while this one was open. */
export function isNewRound(error: unknown) {
	return (
		isConflict(error) &&
		/newer review round/i.test(String((error as { message?: unknown }).message))
	);
}

export function isConflict(error: unknown) {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { code?: unknown }).code === "CONFLICT"
	);
}

export type ReviewData = {
	batch: OsReviewBatch | null;
	feedback: OsReviewFeedback[];
};
export type FeedbackInput = {
	batchId: string;
	cardId: string;
	expectedRevision: number;
	decision: Decision;
	editedReply: string;
	reason: string;
};
/**
 * Where one review is read from and saved to. A share recipient and a
 * workspace member reach the same batch and the same per-reviewer feedback
 * record through different authorized entry points; the UI is identical.
 */
export type ReviewSource = {
	key: string;
	load: () => Promise<ReviewData>;
	save: (input: FeedbackInput) => Promise<{ feedback: OsReviewFeedback }>;
};

export function shareReviewSource(
	shareId: string,
	sessionToken: string,
): ReviewSource {
	return {
		key: `share:${shareId}:${sessionToken}`,
		load: async () =>
			(await import("@/lib/api")).osApi.osShares.reviews.get({
				shareId,
				sessionToken,
			}),
		save: async (input) =>
			(await import("@/lib/api")).osApi.osShares.reviews.saveFeedback({
				shareId,
				sessionToken,
				...input,
			}),
	};
}

export function useReviewData(source: ReviewSource) {
	const [data, setData] = useState<ReviewData | null>(null);
	const [failed, setFailed] = useState(false);
	const [loadAttempt, setLoadAttempt] = useState(0);
	const { key, load } = source;
	useEffect(() => {
		setData(null);
		setFailed(false);
		let alive = true;
		load().then(
			(value) => {
				if (alive) setData(value);
			},
			() => {
				if (alive) setFailed(true);
			},
		);
		return () => {
			alive = false;
		};
	}, [key, load, loadAttempt]);
	return {
		data,
		failed,
		refetch: () => setLoadAttempt((attempt) => attempt + 1),
	};
}
