import type { KeyboardEvent, RefObject } from "react";
import type { OsReviewBatch } from "@tedix/api-contract/schemas/os-share-reviews";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { cn } from "@/lib/utils";
import { StatusIcon } from "./shared-review-card";
import {
	DECISION_LABEL,
	EFFORT_VARIANT,
	isDirty,
	recommendationVariant,
	type Draft,
	type Filter,
	type Saved,
} from "./shared-review-state";

export function ReviewList({
	listRef,
	visible,
	selectedId,
	mobileDetail,
	total,
	reviewedCount,
	filter,
	onFilter,
	recommendationFilter,
	onRecommendationFilter,
	recommendationOptions,
	recommendations,
	drafts,
	saved,
	onChoose,
	onMove,
}: {
	listRef: RefObject<HTMLUListElement | null>;
	visible: OsReviewBatch["cards"];
	selectedId: string | undefined;
	mobileDetail: boolean;
	total: number;
	reviewedCount: number;
	filter: Filter;
	onFilter: (filter: Filter) => void;
	recommendationFilter: string;
	onRecommendationFilter: (value: string) => void;
	recommendationOptions: { value: string; label: string }[];
	recommendations: Record<
		string,
		{ recommendation: string | null; rationale: string }
	>;
	drafts: Record<string, Draft>;
	saved: Record<string, Saved>;
	onChoose: (cardId: string) => void;
	onMove: (cardId: string) => void;
}) {
	const tabStopIndex = Math.max(
		0,
		visible.findIndex((card) => card.id === selectedId),
	);

	function onListKey(event: KeyboardEvent<HTMLUListElement>) {
		const target =
			event.key === "ArrowDown"
				? visible[Math.min(visible.length - 1, tabStopIndex + 1)]
				: event.key === "ArrowUp"
					? visible[Math.max(0, tabStopIndex - 1)]
					: event.key === "Home"
						? visible[0]
						: event.key === "End"
							? visible[visible.length - 1]
							: undefined;
		if (!target) return;
		event.preventDefault();
		onMove(target.id);
	}

	return (
		<Surface
			tier="panel"
			render={<nav aria-label="Suggestions" />}
			className={cn(
				"flex-col gap-2 p-2 lg:min-h-0",
				mobileDetail ? "hidden lg:flex" : "flex",
			)}
		>
			<div className="grid shrink-0 gap-2 px-1 pt-1">
				<SegmentedControl<Filter>
					ariaLabel="Show"
					compact
					value={filter}
					onValueChange={onFilter}
					options={[
						{ value: "all", label: `All ${total}` },
						{ value: "open", label: `To review ${total - reviewedCount}` },
						{ value: "done", label: `Reviewed ${reviewedCount}` },
					]}
				/>
				{recommendationOptions.length > 0 && (
					<div className="grid min-w-0 gap-1">
						<span className="type-tedix-caption text-kumo-subtle">
							Suggested
						</span>
						<SegmentedControl<string>
							ariaLabel="Filter by suggestion"
							className="w-full flex-wrap"
							compact
							value={recommendationFilter}
							onValueChange={onRecommendationFilter}
							options={recommendationOptions}
						/>
					</div>
				)}
			</div>
			<ul
				ref={listRef}
				className="m-0 grid list-none content-start gap-1 p-0 lg:min-h-0 lg:overflow-y-auto lg:overscroll-contain"
				onKeyDown={onListKey}
			>
				{visible.map((card, index) => {
					const rec = recommendations[card.id]!;
					const draft = drafts[card.id]!;
					const cardSaved = saved[card.id]!;
					const dirty = isDirty(draft, cardSaved);
					const active = card.id === selectedId;
					return (
						<li key={card.id}>
							<Button
								variant="ghost"
								multiline
								data-card-id={card.id}
								aria-current={active ? "true" : undefined}
								tabIndex={index === tabStopIndex ? 0 : -1}
								onClick={() => onChoose(card.id)}
								className={cn(
									"grid w-full justify-stretch gap-1.5 border px-3 py-2.5 text-left font-normal",
									active
										? "border-kumo-brand bg-kumo-tint"
										: "border-transparent",
								)}
							>
								<span className="flex items-start gap-2">
									<StatusIcon saved={cardSaved} dirty={dirty} />
									<span className="min-w-0 flex-1 type-tedix-label font-medium text-kumo-default">
										{card.title}
									</span>
								</span>
								<span className="flex flex-wrap gap-1 pl-6">
									{rec.recommendation && (
										<Badge variant={recommendationVariant(rec.recommendation)}>
											{rec.recommendation}
										</Badge>
									)}
									<Badge variant={EFFORT_VARIANT[card.effort]}>
										{card.effort} effort
									</Badge>
								</span>
								<span className="pl-6 type-tedix-caption text-kumo-subtle">
									{dirty
										? "Unsaved changes"
										: cardSaved.revision > 0
											? `Saved · ${DECISION_LABEL[cardSaved.decision]}`
											: "Not reviewed yet"}
								</span>
							</Button>
						</li>
					);
				})}
				{visible.length === 0 && (
					<li className="p-3 type-tedix-body text-kumo-subtle">
						Nothing matches this filter.
					</li>
				)}
			</ul>
		</Surface>
	);
}
