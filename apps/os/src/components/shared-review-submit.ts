import { useCallback, useEffect, useState } from "react";
import type {
	OsReviewBatch,
	OsReviewFeedback,
} from "@tedix/api-contract/contracts/os-shares";
import {
	isConflict,
	isDirty,
	isNewRound,
	savedFrom,
	type Card,
	type Draft,
	type ReviewSource,
	type Saved,
} from "./shared-review-state";

export function useReviewSubmit({
	batch,
	feedback,
	source,
}: {
	batch: OsReviewBatch;
	feedback: OsReviewFeedback[];
	source: ReviewSource;
}) {
	const [saved, setSaved] = useState<Record<string, Saved>>(() =>
		Object.fromEntries(
			batch.cards.map((card) => [
				card.id,
				savedFrom(
					card,
					feedback.find((f) => f.cardId === card.id),
				),
			]),
		),
	);
	const [drafts, setDrafts] = useState<Record<string, Draft>>(() =>
		Object.fromEntries(
			Object.entries(saved).map(([id, value]) => [
				id,
				{ ...value, save: "idle" },
			]),
		),
	);

	const unsavedCount = batch.cards.filter((card) =>
		isDirty(drafts[card.id]!, saved[card.id]!),
	).length;

	// Warn before leaving with edits that were never saved.
	useEffect(() => {
		if (unsavedCount === 0) return;
		const warn = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [unsavedCount]);

	const update = useCallback(
		(cardId: string, patch: Partial<Saved>) =>
			setDrafts((current) => ({
				...current,
				[cardId]: { ...current[cardId]!, ...patch, save: "idle" },
			})),
		[],
	);

	const save = useCallback(
		async (card: Card) => {
			const draft = drafts[card.id]!;
			if (draft.save === "saving") return;
			setDrafts((current) => ({
				...current,
				[card.id]: { ...current[card.id]!, save: "saving" },
			}));
			try {
				const result = await source.save({
					batchId: batch.id,
					cardId: card.id,
					expectedRevision: draft.revision,
					decision: draft.decision,
					editedReply: draft.reply,
					reason: draft.reason,
				});
				const next: Saved = {
					decision: draft.decision,
					reply: draft.reply,
					reason: draft.reason,
					revision: result.feedback.revision,
					updatedAt: result.feedback.updatedAt ?? new Date().toISOString(),
				};
				setSaved((current) => ({ ...current, [card.id]: next }));
				setDrafts((current) => ({
					...current,
					[card.id]: {
						...current[card.id]!,
						revision: next.revision,
						updatedAt: next.updatedAt,
						save: "saved",
					},
				}));
			} catch (error) {
				setDrafts((current) => ({
					...current,
					[card.id]: {
						...current[card.id]!,
						save: isNewRound(error)
							? "newRound"
							: isConflict(error)
								? "conflict"
								: "error",
					},
				}));
			}
		},
		[batch.id, drafts, source],
	);

	// After a conflict, load the latest saved feedback but keep the reviewer's
	// text: saving again is a deliberate choice to replace the newer version.
	const reloadLatest = useCallback(
		async (card: Card) => {
			try {
				const latest = await source.load();
				if (!latest.batch || latest.batch.id !== batch.id) throw new Error();
				const next = savedFrom(
					card,
					latest.feedback.find((f) => f.cardId === card.id),
				);
				setSaved((current) => ({ ...current, [card.id]: next }));
				setDrafts((current) => ({
					...current,
					[card.id]: {
						...current[card.id]!,
						revision: next.revision,
						updatedAt: next.updatedAt,
						save: "idle",
					},
				}));
			} catch {
				setDrafts((current) => ({
					...current,
					[card.id]: { ...current[card.id]!, save: "error" },
				}));
			}
		},
		[batch.id, source],
	);

	return { saved, drafts, unsavedCount, update, save, reloadLatest };
}
