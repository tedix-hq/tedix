import { Text } from "@/components/kumo/text";
import { useMemo, useRef, useState, type ReactNode } from "react";
import type {
	OsReviewBatch,
	OsReviewFeedback,
} from "@tedix/api-contract/schemas/os-share-reviews";
import { LoadError } from "@/components/kumo/alert";
import { Progress } from "@/components/kumo/progress";
import { Surface } from "@/components/kumo/surface";
import { ListSkeleton } from "./list-skeleton";
import { CardDetail } from "./shared-review-card";
import { ReviewList } from "./shared-review-list";
import {
	isReviewed,
	shareReviewSource,
	splitRecommendation,
	useReviewData,
	type Filter,
	type ReviewSource,
} from "./shared-review-state";
import { useReviewSubmit } from "./shared-review-submit";

export function SharedReviewBatch({
	shareId,
	sessionToken,
	fallback,
}: {
	shareId: string;
	sessionToken: string;
	fallback: ReactNode;
}) {
	const source = useMemo(
		() => shareReviewSource(shareId, sessionToken),
		[shareId, sessionToken],
	);
	const { data, failed, refetch } = useReviewData(source);
	if (failed)
		return (
			<LoadError
				title="Review unavailable"
				help="Try again. If the review still won't open, check your access or ask for a new link."
				onRetry={refetch}
			/>
		);
	if (!data)
		return (
			<div role="status" aria-busy="true" aria-label="Opening review">
				<ListSkeleton />
			</div>
		);
	if (!data.batch) return fallback;
	return (
		<ReviewApp
			// A new batch never inherits another batch's local edits.
			key={data.batch.id}
			batch={data.batch}
			feedback={data.feedback}
			source={source}
		/>
	);
}

function ReviewApp({
	batch,
	feedback,
	source,
}: {
	batch: OsReviewBatch;
	feedback: OsReviewFeedback[];
	source: ReviewSource;
}) {
	const { saved, drafts, unsavedCount, update, save, reloadLatest } =
		useReviewSubmit({ batch, feedback, source });
	const [selectedId, setSelectedId] = useState(batch.cards[0]?.id ?? "");
	// Mobile shows the list or one card; desktop always shows both.
	const [mobileDetail, setMobileDetail] = useState(false);
	const [filter, setFilter] = useState<Filter>("all");
	const [recommendationFilter, setRecommendationFilter] = useState("any");

	const recommendations = useMemo(
		() =>
			Object.fromEntries(
				batch.cards.map((card) => [
					card.id,
					splitRecommendation(card.relevance),
				]),
			),
		[batch.cards],
	);
	const recommendationOptions = useMemo(() => {
		const labels = [
			...new Set(
				batch.cards
					.map((card) => recommendations[card.id]?.recommendation)
					.filter((label): label is string => Boolean(label)),
			),
		];
		return labels.length > 1
			? [
					{ value: "any", label: "Any" },
					...labels.map((label) => ({ value: label, label })),
				]
			: [];
	}, [batch.cards, recommendations]);

	const reviewedCount = batch.cards.filter((card) =>
		isReviewed(saved[card.id]!),
	).length;

	const visible = batch.cards.filter((card) => {
		const done = isReviewed(saved[card.id]!);
		if (filter === "open" && done) return false;
		if (filter === "done" && !done) return false;
		if (
			recommendationFilter !== "any" &&
			recommendations[card.id]?.recommendation !== recommendationFilter
		)
			return false;
		return true;
	});
	const selected =
		batch.cards.find((card) => card.id === selectedId) ?? batch.cards[0];

	const listRef = useRef<HTMLUListElement>(null);
	function focusCard(cardId: string) {
		listRef.current
			?.querySelector<HTMLButtonElement>(
				`[data-card-id="${CSS.escape(cardId)}"]`,
			)
			?.focus();
	}
	function choose(cardId: string) {
		setSelectedId(cardId);
		setMobileDetail(true);
		// Small screens scroll the page; start the opened card at its top.
		if (!window.matchMedia?.("(min-width: 64rem)").matches)
			requestAnimationFrame(() =>
				listRef.current
					?.closest("section")
					?.querySelector("article")
					?.scrollIntoView({ block: "start" }),
			);
	}

	const position = selected
		? batch.cards.findIndex((card) => card.id === selected.id)
		: -1;
	const total = batch.cards.length;

	return (
		<section
			aria-label="Review"
			className="flex flex-1 flex-col gap-3 lg:min-h-0"
		>
			<Surface
				tier="panel"
				variant="raised"
				render={<header />}
				className="grid shrink-0 gap-2 p-3 sm:p-4"
			>
				<div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
					<div className="min-w-0">
						<Text
							as="h2"
							role="dialog"
							weight="semibold"
							tone="strong"
							className="m-0"
						>
							{batch.title}
						</Text>
						<p className="m-0 type-tedix-body text-kumo-subtle">
							Your feedback is saved for the team under your name. Nothing is
							posted anywhere and the source research stays unchanged.
						</p>
					</div>
					<p
						className="m-0 shrink-0 type-tedix-label font-medium text-kumo-default"
						aria-live="polite"
					>
						{reviewedCount} of {total} reviewed
						{unsavedCount > 0 && (
							<span className="text-kumo-warning">
								{" "}
								· {unsavedCount} unsaved
							</span>
						)}
					</p>
				</div>
				<Progress
					value={total === 0 ? 0 : Math.round((reviewedCount / total) * 100)}
					aria-label={`${reviewedCount} of ${total} reviewed`}
				/>
			</Surface>

			<div className="grid flex-1 gap-3 lg:min-h-0 lg:grid-cols-[minmax(17rem,22rem)_minmax(0,1fr)]">
				<ReviewList
					listRef={listRef}
					visible={visible}
					selectedId={selected?.id}
					mobileDetail={mobileDetail}
					total={total}
					reviewedCount={reviewedCount}
					filter={filter}
					onFilter={setFilter}
					recommendationFilter={recommendationFilter}
					onRecommendationFilter={setRecommendationFilter}
					recommendationOptions={recommendationOptions}
					recommendations={recommendations}
					drafts={drafts}
					saved={saved}
					onChoose={choose}
					onMove={(cardId) => {
						setSelectedId(cardId);
						focusCard(cardId);
					}}
				/>

				{selected && (
					<CardDetail
						key={selected.id}
						className={mobileDetail ? "flex" : "hidden lg:flex"}
						card={selected}
						recommendation={recommendations[selected.id]!}
						draft={drafts[selected.id]!}
						saved={saved[selected.id]!}
						position={position}
						total={total}
						onBack={() => {
							setMobileDetail(false);
							requestAnimationFrame(() => focusCard(selected.id));
						}}
						onStep={(delta) => {
							const next = batch.cards[position + delta];
							if (next) setSelectedId(next.id);
						}}
						onChange={(patch) => update(selected.id, patch)}
						onSave={() => void save(selected)}
						onReload={() => void reloadLatest(selected)}
					/>
				)}
			</div>
		</section>
	);
}
