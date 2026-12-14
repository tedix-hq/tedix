import { Search } from "lucide-react";
import type * as React from "react";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { FullscreenGallery } from "../../components/fullscreen-gallery";
import { LayoutEmpty } from "../../components/layout-primitives/layout-empty";
import {
	Carousel,
	CarouselContent,
	CarouselItem,
	CarouselNext,
	CarouselPrevious,
} from "../../components/carousel";
import { LayoutGroup, motion } from "motion/react";
import { BatchModeMultiRow } from "./batch-multi-row";
import { LAYOUT_SPRING_TRANSITION } from "./constants";
import type { ListingGroup } from "./types";

interface ComparisonResultsViewProps<T extends LayoutItem> {
	batchMode: boolean;
	processedGroups: ListingGroup<T>[];
	processedResults: T[];
	renderResultCard?: (result: T) => React.ReactNode;
	renderDefaultPriceCard: (
		result: T,
		compact: boolean,
		groupBestPrice?: number | null,
	) => React.ReactNode;
	isInFullscreen: boolean;
	query?: string;
	allowFullscreen: boolean;
	onFullscreenToggle: () => void;
}

/** Results content: batch rows, fullscreen grid or inline carousel */
export function ComparisonResultsView<T extends LayoutItem>({
	batchMode,
	processedGroups,
	processedResults,
	renderResultCard,
	renderDefaultPriceCard,
	isInFullscreen,
	query,
	allowFullscreen,
	onFullscreenToggle,
}: ComparisonResultsViewProps<T>) {
	if (batchMode && processedGroups.length > 0) {
		return (
			<BatchModeMultiRow
				groups={processedGroups}
				renderResultCard={renderResultCard}
				renderDefaultPriceCard={renderDefaultPriceCard}
			/>
		);
	}
	if (processedResults.length === 0) {
		return (
			<LayoutEmpty
				icon={Search}
				title="No results found"
				description="Try adjusting your search or filter criteria"
			/>
		);
	}
	if (isInFullscreen) {
		// FullscreenGallery for immersive browsing
		return (
			<FullscreenGallery
				items={processedResults}
				title={query ? `Results for "${query}"` : "Search Results"}
				onClose={onFullscreenToggle}
				renderItem={(result) =>
					renderResultCard
						? renderResultCard(result)
						: renderDefaultPriceCard(result, false)
				}
			/>
		);
	}
	// Carousel for inline mode with fullscreen button
	return (
		<div className="relative">
			<Carousel
				opts={{
					align: "start",
					loop: false,
				}}
				className="@container w-full"
				gap="1.25rem"
				onRequestFullscreen={allowFullscreen ? onFullscreenToggle : undefined}
				showFullscreenButton={allowFullscreen}
			>
				<CarouselContent>
					<LayoutGroup id="comparison-carousel">
						{processedResults.map((result) => (
							<CarouselItem
								key={result.id}
								className="@[480px]:basis-1/3 @[768px]:basis-1/4 basis-1/2"
							>
								<motion.div
									layout
									layoutId={`carousel-item-${result.id}`}
									transition={LAYOUT_SPRING_TRANSITION}
								>
									{renderResultCard
										? renderResultCard(result)
										: renderDefaultPriceCard(result, true)}
								</motion.div>
							</CarouselItem>
						))}
					</LayoutGroup>
				</CarouselContent>
				<CarouselPrevious className="-left-4 hidden sm:flex" />
				<CarouselNext className="-right-4 hidden sm:flex" />
			</Carousel>
		</div>
	);
}
