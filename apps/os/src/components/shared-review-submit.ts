import { useCallback, useEffect, useRef, useState } from "react";
import type {
	OsReviewBatch,
	OsReviewFeedback,
} from "@tedix/api-contract/schemas/os-share-reviews";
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
	const latestDrafts = useRef(drafts);
	const patchDraft = useCallback((cardId: string, patch: Partial<Draft>) => {
		const current = latestDrafts.current;
		latestDrafts.current = {
			...current,
			[cardId]: { ...current[cardId]!, ...patch },
		};
		setDrafts(latestDrafts.current);
	}, []);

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
		(cardId: string, patch: Partial<Saved>) => {
			const draft = latestDrafts.current[cardId]!;
			patchDraft(cardId, { ...patch, save: draft.pending ? "saving" : "idle" });
		},
		[patchDraft],
	);

	const save = useCallback(
		async (card: Card) => {
			const draft = latestDrafts.current[card.id]!;
			if (draft.pending && !isDirty(draft, draft.pending)) return;

			const { decision, reply, reason, revision, updatedAt } = draft;
			let submission = { decision, reply, reason, revision, updatedAt };
			patchDraft(card.id, { save: "saving", pending: submission });
			if (draft.pending) return;

			try {
				while (true) {
					const result = await source.save({
						batchId: batch.id,
						cardId: card.id,
						expectedRevision: submission.revision,
						decision: submission.decision,
						editedReply: submission.reply,
						reason: submission.reason,
					});
					const next: Saved = {
						...submission,
						revision: result.feedback.revision,
						updatedAt: result.feedback.updatedAt ?? new Date().toISOString(),
					};
					setSaved((current) => ({ ...current, [card.id]: next }));

					// Only an explicit save replaces the pending snapshot; typing
					// alone never queues another request.
					const pending = latestDrafts.current[card.id]!.pending;
					const queued =
						pending && isDirty(pending, next) ? pending : undefined;
					patchDraft(card.id, {
						revision: next.revision,
						updatedAt: next.updatedAt,
						save: queued ? "saving" : "saved",
						pending: queued,
					});
					if (!queued) return;
					submission = { ...queued, revision: next.revision };
				}
			} catch (error) {
				patchDraft(card.id, {
					pending: undefined,
					save: isNewRound(error)
						? "newRound"
						: isConflict(error)
							? "conflict"
							: "error",
				});
			}
		},
		[batch.id, patchDraft, source],
	);

	// After a conflict, load the latest saved feedback but keep the reviewer's
	// text: saving again is a deliberate choice to replace the newer version.
	const reloadLatest = useCallback(
		async (card: Card) => {
			const revision = latestDrafts.current[card.id]!.revision;
			const canApplyReload = () => {
				const draft = latestDrafts.current[card.id]!;
				return !draft.pending && draft.revision === revision;
			};
			try {
				const latest = await source.load();
				if (!canApplyReload()) return;
				if (!latest.batch || latest.batch.id !== batch.id) throw new Error();
				const next = savedFrom(
					card,
					latest.feedback.find((f) => f.cardId === card.id),
				);
				setSaved((current) => ({ ...current, [card.id]: next }));
				patchDraft(card.id, {
					revision: next.revision,
					updatedAt: next.updatedAt,
					save: "idle",
				});
			} catch {
				if (canApplyReload()) patchDraft(card.id, { save: "error" });
			}
		},
		[batch.id, patchDraft, source],
	);

	return { saved, drafts, unsavedCount, update, save, reloadLatest };
}
