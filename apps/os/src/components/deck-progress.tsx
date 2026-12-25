import { decisionText } from "@/shared/os-copy-decisions";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";

export function DeckProgress({
	total,
	position,
	filtered,
	leading,
	paging,
	counting = false,
	partial = false,
}: {
	total: number;
	position: number;
	filtered: boolean;
	/** The card's state and date, on the counter line so the meta is one line. */
	leading?: ReactNode;
	/** Some sources are still loading, so the total is not known yet. */
	counting?: boolean;
	/** Slower sources are still loading, so the total may grow. */
	partial?: boolean;
	/** Previous and Next controls on either side of the position. */
	paging?: { label: string; previous: ReactNode; next: ReactNode };
}) {
	const label = counting
		? decisionText("Counting cards…")
		: `${position} ${decisionText("of")} ${total}${partial ? "+" : ""} ${decisionText("decisions")}${filtered ? ` · ${decisionText("filtered")}` : ""}`;
	const [announcement, setAnnouncement] = useState("");
	useEffect(() => {
		// Search updates the display immediately, but speaks only after typing pauses.
		if (counting) return;
		const timer = setTimeout(() => setAnnouncement(label), 600);
		return () => clearTimeout(timer);
	}, [label, counting]);
	return (
		<div className="fd-card-progress grid gap-1" data-deck-progress>
			<div className="fd-deck-meta flex min-w-0 items-center justify-between gap-2">
				{leading ?? <span />}
				{paging ? (
					// Desktop pages on this line; phones page under the card.
					<nav
						aria-label={paging.label}
						data-deck-paging
						data-focus-ring="inset"
						className="flex shrink-0 items-center"
					>
						<span className="max-sm:hidden">{paging.previous}</span>
						<Text
							role="label"
							tone="secondary"
							className="px-2 text-right tabular-nums"
						>
							{label}
						</Text>
						<span className="max-sm:hidden">{paging.next}</span>
					</nav>
				) : (
					<Text
						role="label"
						tone="secondary"
						className="shrink-0 px-2 text-right tabular-nums"
					>
						{label}
					</Text>
				)}
			</div>
			<span
				className="sr-only"
				role="status"
				aria-live="polite"
				aria-atomic="true"
			>
				{counting ? "" : announcement}
			</span>
		</div>
	);
}

export function DeckCompletion({
	total,
	filtered,
	saving,
	detailsOnly,
	onClearFilters,
}: {
	total: number;
	filtered: boolean;
	saving: boolean;
	/** Proposals that only miss details are still listed under the deck. */
	detailsOnly: boolean;
	onClearFilters: () => void;
}) {
	return (
		<section className="fd-closure">
			<Text as="h2" className="fd-closure-title">
				{saving
					? "Saving your last decisions…"
					: `All ${total} done${filtered ? " in this filter" : ""} — nice.`}
			</Text>
			<Text tone="secondary">
				{filtered
					? "Clear your filters to see what else is waiting."
					: detailsOnly
						? decisionText("Only proposals that miss details are left.")
						: "Nothing else waiting in Decisions."}
			</Text>
			{filtered && (
				<Button variant="outline" onClick={onClearFilters}>
					Clear filters
				</Button>
			)}
			<Link href="/work?tab=in-progress" variant="plain">
				See work in progress
			</Link>
		</section>
	);
}

export function DeckCardSkeleton() {
	return (
		<div className="w-full shrink-0 p-4">
			<Skeleton
				className="h-60 w-full"
				role="status"
				aria-label="Loading decision"
			/>
		</div>
	);
}
