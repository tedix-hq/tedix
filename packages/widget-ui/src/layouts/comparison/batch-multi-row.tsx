import { AlertTriangle, ChevronDown } from "lucide-react";
import { LayoutGroup, motion } from "motion/react";
import * as React from "react";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { Badge } from "../../components/badge";
import { Button } from "../../components/button";
import {
	Carousel,
	CarouselContent,
	CarouselItem,
	CarouselNext,
	CarouselPrevious,
} from "../../components/carousel";
import { LAYOUT_SPRING_TRANSITION } from "./constants";
import type { ListingGroup } from "./types";

interface BatchModeMultiRowProps<T extends LayoutItem> {
	groups: ListingGroup<T>[];
	renderResultCard?: (result: T) => React.ReactNode;
	/** Render function that receives item, compact flag, and per-group best price */
	renderDefaultPriceCard: (
		result: T,
		compact: boolean,
		groupBestPrice: number | null,
	) => React.ReactNode;
	/** Maximum groups to show initially (default: 4). Additional groups show via "Show more" */
	maxVisibleGroups?: number;
	/** Text for "Show more" button */
	showMoreText?: string;
}

/**
 * Multi-row stacked carousels for batch mode (Netflix-style).
 * Shows all listing groups simultaneously - one carousel per row.
 * Follows Apps SDK guidelines: no tabs, no deep navigation within cards.
 *
 * Each row has its own "Best Price" calculation (per-group, not global).
 */
export function BatchModeMultiRow<T extends LayoutItem>({
	groups,
	renderResultCard,
	renderDefaultPriceCard,
	maxVisibleGroups = 4,
	showMoreText = "Show more groups",
}: BatchModeMultiRowProps<T>) {
	const [showAll, setShowAll] = React.useState(false);

	// Show all groups if <= maxVisibleGroups, or if user clicked "Show more"
	const visibleGroups =
		showAll || groups.length <= maxVisibleGroups
			? groups
			: groups.slice(0, maxVisibleGroups);

	const hasMoreGroups = groups.length > maxVisibleGroups && !showAll;

	// Compute best price per group (memoized)
	const groupBestPrices = React.useMemo(() => {
		return groups.map((group) => {
			const prices = group.items
				.filter((item) => item.price?.amount != null)
				.map((item) => item.price!.amount);
			return prices.length > 0 ? Math.min(...prices) : null;
		});
	}, [groups]);

	return (
		<div className="space-y-6">
			{visibleGroups.map((group, groupIndex) => {
				const groupBestPrice = groupBestPrices[groupIndex] ?? null;

				return (
					<div key={group.query} className="space-y-2">
						{/* Row header: listing query + count */}
						<div className="flex items-center gap-2">
							<h3 className="font-medium text-foreground text-sm">
								{group.query}
							</h3>
							<Badge variant="secondary" size="sm" pill>
								{group.items.length}
							</Badge>
							{group.error && (
								<AlertTriangle className="h-3.5 w-3.5 text-destructive" />
							)}
						</div>

						{/* Row content */}
						{group.error ? (
							<div className="rounded-lg border border-destructive/20 bg-destructive/5 p-3">
								<p className="text-muted-foreground text-xs">{group.error}</p>
							</div>
						) : group.items.length === 0 ? (
							<div className="rounded-lg border border-border bg-muted/20 p-3 text-center">
								<p className="text-muted-foreground text-xs">
									No results found
								</p>
							</div>
						) : (
							<Carousel
								opts={{
									align: "start",
									loop: false,
								}}
								className="@container w-full"
								gap="0.75rem"
							>
								<CarouselContent>
									<LayoutGroup id={`multirow-carousel-${groupIndex}`}>
										{group.items.map((result) => (
											<CarouselItem
												key={result.id}
												className="@[480px]:basis-1/3 @[768px]:basis-1/4 basis-1/2"
											>
												<motion.div
													layout
													// Prefix with groupIndex to avoid collision when same item appears in multiple groups
													layoutId={`multirow-g${groupIndex}-item-${result.id}`}
													transition={LAYOUT_SPRING_TRANSITION}
												>
													{renderResultCard
														? renderResultCard(result)
														: renderDefaultPriceCard(
																result,
																true,
																groupBestPrice,
															)}
												</motion.div>
											</CarouselItem>
										))}
									</LayoutGroup>
								</CarouselContent>
								<CarouselPrevious className="-left-3 hidden sm:flex" />
								<CarouselNext className="-right-3 hidden sm:flex" />
							</Carousel>
						)}
					</div>
				);
			})}

			{/* Show more button for >maxVisibleGroups */}
			{hasMoreGroups && (
				<div className="flex justify-center pt-2">
					<Button
						variant="outline"
						size="sm"
						onClick={() => setShowAll(true)}
						className="gap-1"
					>
						<ChevronDown className="h-4 w-4" />
						{showMoreText} ({groups.length - maxVisibleGroups} more)
					</Button>
				</div>
			)}
		</div>
	);
}
