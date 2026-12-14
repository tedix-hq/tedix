import { AnimatePresence, motion } from "motion/react";
import type * as React from "react";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { cn } from "../../lib/utils";
import { ComparisonAlertView } from "./alert-view";
import { ComparisonCompareView } from "./compare-view";
import { ComparisonResultsView } from "./results-view";
import type { ResolvedComparisonStrings } from "./strings";
import type { ComparisonView, ListingGroup } from "./types";

interface ComparisonContentProps<T extends LayoutItem> {
	view: ComparisonView;
	isInFullscreen: boolean;
	allowFullscreen: boolean;
	onFullscreenToggle: () => void;
	// Results view
	batchMode: boolean;
	processedGroups: ListingGroup<T>[];
	processedResults: T[];
	renderResultCard?: (result: T) => React.ReactNode;
	renderDefaultPriceCard: (
		result: T,
		compact: boolean,
		groupBestPrice?: number | null,
	) => React.ReactNode;
	query?: string;
	// Compare view
	selectedItems: T[];
	strings: ResolvedComparisonStrings;
	currency: string;
	locale: string;
	renderCompareTable?: (items: T[]) => React.ReactNode;
	onRequestAIComparison?: (items: T[]) => void;
	onBackToResults: () => void;
	// Alert view
	priceAlertItem: T | null;
	renderPriceAlert?: (item: T) => React.ReactNode;
	targetPrice: string;
	onTargetPriceChange: (value: string) => void;
	onSetAlert: () => void;
	onCancelAlert: () => void;
}

/** Animated content area that switches between the results, compare and alert views */
export function ComparisonContent<T extends LayoutItem>({
	view,
	isInFullscreen,
	allowFullscreen,
	onFullscreenToggle,
	batchMode,
	processedGroups,
	processedResults,
	renderResultCard,
	renderDefaultPriceCard,
	query,
	selectedItems,
	strings,
	currency,
	locale,
	renderCompareTable,
	onRequestAIComparison,
	onBackToResults,
	priceAlertItem,
	renderPriceAlert,
	targetPrice,
	onTargetPriceChange,
	onSetAlert,
	onCancelAlert,
}: ComparisonContentProps<T>) {
	// Apps SDK guideline: "No nested scrolling" in inline mode
	// Fullscreen can scroll since it's an immersive takeover
	return (
		<div
			className={cn(isInFullscreen && "h-[calc(100vh-140px)] overflow-y-auto")}
		>
			<div className="mx-auto max-w-7xl p-4 sm:p-6">
				<AnimatePresence mode="wait">
					{/* Results View */}
					{view === "results" && (
						<motion.div
							key="results"
							initial={{ opacity: 0, x: -20 }}
							animate={{ opacity: 1, x: 0 }}
							exit={{ opacity: 0, x: 20 }}
						>
							<ComparisonResultsView
								batchMode={batchMode}
								processedGroups={processedGroups}
								processedResults={processedResults}
								renderResultCard={renderResultCard}
								renderDefaultPriceCard={renderDefaultPriceCard}
								isInFullscreen={isInFullscreen}
								query={query}
								allowFullscreen={allowFullscreen}
								onFullscreenToggle={onFullscreenToggle}
							/>
						</motion.div>
					)}

					{/* Compare View */}
					{view === "compare" && (
						<motion.div
							key="compare"
							initial={{ opacity: 0, x: -20 }}
							animate={{ opacity: 1, x: 0 }}
							exit={{ opacity: 0, x: 20 }}
							className="space-y-4"
						>
							<ComparisonCompareView
								items={selectedItems}
								strings={strings}
								currency={currency}
								locale={locale}
								renderCompareTable={renderCompareTable}
								onRequestAIComparison={onRequestAIComparison}
								onBackToResults={onBackToResults}
							/>
						</motion.div>
					)}

					{/* Price Alert View */}
					{view === "alert" && priceAlertItem && (
						<motion.div
							key="alert"
							initial={{ opacity: 0, scale: 0.95 }}
							animate={{ opacity: 1, scale: 1 }}
							exit={{ opacity: 0, scale: 0.95 }}
							className="mx-auto mt-12 max-w-md"
						>
							<ComparisonAlertView
								item={priceAlertItem}
								currency={currency}
								locale={locale}
								renderPriceAlert={renderPriceAlert}
								targetPrice={targetPrice}
								onTargetPriceChange={onTargetPriceChange}
								onSetAlert={onSetAlert}
								onCancel={onCancelAlert}
							/>
						</motion.div>
					)}
				</AnimatePresence>
			</div>
		</div>
	);
}
