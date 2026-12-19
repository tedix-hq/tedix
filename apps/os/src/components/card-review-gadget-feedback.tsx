import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type {
	OsReviewBatch,
	OsReviewFeedback,
} from "@tedix/api-contract/schemas/os-share-reviews";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { LoadError } from "@/components/kumo/alert";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { gadgetReviewQueryOptions } from "@/lib/query-options/workspaces";
import { osQuery } from "@/lib/os-query-options";

type Decision = OsReviewFeedback["decision"];
type Card = OsReviewBatch["cards"][number];
type Draft = { decision: Decision; reason: string };

const DECISIONS = [
	{ value: "needs_checking", label: "Not sure yet" },
	{ value: "edit", label: "Use with changes" },
	{ value: "ready", label: "Looks good" },
	{ value: "skip", label: "Skip" },
] as const satisfies readonly { value: Decision; label: string }[];
const DECISION_LABEL = Object.fromEntries(
	DECISIONS.map((d) => [d.value, d.label]),
) as Record<Decision, string>;

/**
 * What the signed-in reviewer has said about each suggestion sent to this
 * app, with a way to save more. Saving never changes the source document.
 */
export function GadgetReviewFeedback({
	workspaceId,
	gadgetId,
}: {
	workspaceId: string;
	gadgetId: string;
}) {
	const queryClient = useQueryClient();
	const options = gadgetReviewQueryOptions(workspaceId, gadgetId);
	const review = useQuery(options);
	const [drafts, setDrafts] = useState<Record<string, Draft>>({});
	const [failed, setFailed] = useState<{ cardId: string; conflict: boolean }>();
	const save = useMutation({
		...osQuery.osShares.reviews.saveGadgetFeedback.mutationOptions(),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: options.queryKey }),
	});

	if (review.isError)
		return (
			<LoadError
				title="Review feedback didn't load"
				help="Try again in a moment."
				error={review.error}
				retrying={review.isFetching}
				onRetry={() => void review.refetch()}
			/>
		);
	if (review.isPending)
		return (
			<div role="status" aria-label="Loading review feedback">
				<ListSkeleton rows={2} />
			</div>
		);
	const batch = review.data?.batch;
	if (!batch) return null;

	const saved = (card: Card) =>
		review.data?.feedback.find((entry) => entry.cardId === card.id);
	const current = (card: Card): Draft =>
		drafts[card.id] ?? {
			decision: saved(card)?.decision ?? "needs_checking",
			reason: saved(card)?.reason ?? "",
		};
	const edit = (card: Card, patch: Partial<Draft>) => {
		setFailed(undefined);
		setDrafts((all) => ({ ...all, [card.id]: { ...current(card), ...patch } }));
	};
	const submit = async (card: Card) => {
		const draft = current(card);
		const previous = saved(card);
		setFailed(undefined);
		try {
			await save.mutateAsync({
				workspaceId,
				gadgetId,
				batchId: batch.id,
				cardId: card.id,
				expectedRevision: previous?.revision ?? 0,
				decision: draft.decision,
				editedReply: previous?.editedReply ?? card.draft,
				reason: draft.reason,
			});
			setDrafts(({ [card.id]: _sent, ...rest }) => rest);
		} catch (error) {
			setFailed({
				cardId: card.id,
				conflict: (error as { code?: unknown })?.code === "CONFLICT",
			});
		}
	};

	return (
		<section
			aria-label="Review feedback"
			data-card-review-gadget-feedback
			className="grid gap-3 border-t border-kumo-line pt-4"
		>
			<div className="grid gap-1">
				<Text as="h3" role="section" className="m-0">
					{batch.title}
				</Text>
				<Text role="caption" tone="secondary" className="m-0">
					Your feedback is saved for the team under your name. Nothing is posted
					anywhere and the source document stays unchanged.
				</Text>
			</div>
			<ul className="m-0 grid list-none gap-4 p-0">
				{batch.cards.map((card) => {
					const draft = current(card);
					const previous = saved(card);
					const dirty =
						draft.decision !== (previous?.decision ?? "needs_checking") ||
						draft.reason !== (previous?.reason ?? "");
					const saving = save.isPending && save.variables?.cardId === card.id;
					return (
						<li key={card.id} data-review-card={card.id} className="grid gap-2">
							<Text weight="semibold" tone="strong" className="m-0">
								{card.title}
							</Text>
							<Text role="caption" tone="secondary" className="m-0">
								{previous
									? `Saved · ${DECISION_LABEL[previous.decision]}`
									: "Not reviewed yet"}
							</Text>
							<SegmentedControl
								ariaLabel={`Your decision for ${card.title}`}
								compact
								value={draft.decision}
								options={DECISIONS}
								disabled={saving}
								onValueChange={(decision) => edit(card, { decision })}
							/>
							<Input
								aria-label={`Feedback for ${card.title}`}
								value={draft.reason}
								maxLength={4000}
								disabled={saving}
								placeholder="One sentence: why, or what to change"
								onChange={(event) => edit(card, { reason: event.target.value })}
							/>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<Text
									role="caption"
									tone={failed?.cardId === card.id ? "error" : "secondary"}
									className="m-0"
									aria-live="polite"
								>
									{failed?.cardId === card.id
										? failed.conflict
											? "Someone saved a newer version. The latest is loaded; save again to replace it."
											: "Could not save. Try again in a moment."
										: dirty
											? "Unsaved changes"
											: ""}
								</Text>
								<Button
									size="sm"
									disabled={saving || (!dirty && previous !== undefined)}
									onClick={() => void submit(card)}
								>
									{saving ? "Saving…" : "Save feedback"}
								</Button>
							</div>
						</li>
					);
				})}
			</ul>
		</section>
	);
}
