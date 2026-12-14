"use client";

// Stable default references to prevent infinite re-renders
// (inline defaults like `= []` or `= {}` create new references each render)
const EMPTY_SELECTED_IDS: string[] = [];
const EMPTY_FILTERS: {
	freeShipping?: boolean;
	inStock?: boolean;
	topRated?: boolean;
} = {};

/**
 * ComparisonLayout - Multi-source price comparison experience (Layer 3)
 *
 * A full-featured price comparison UX for price aggregation platforms.
 * Provides complete shopping flows with filtering, sorting, price alerts,
 * and external redirects with legal disclaimers.
 *
 * **Layer**: Layout (Layer 3) - Brand-level, config-driven
 * **Purpose**: Price aggregation and multi-merchant comparison sites
 *
 * **Features:**
 * - Horizontal carousel in inline mode, grid in fullscreen mode
 * - Multi-source search results with responsive layouts
 * - Price comparison with "Best Price" highlighting
 * - Filter chips (Free Shipping, In Stock, Top Rated)
 * - Sort options (Price, Rating, Delivery)
 * - Price alert modal
 * - External redirect with disclaimer (legal compliance)
 * - Comparison table for side-by-side analysis
 * - Price trend indicators (up/down)
 *
 * **Use Cases:**
 * - Google Shopping (merchant listings)
 * - Kayak (travel comparison)
 * - Skyscanner (flight search)
 * - Check24 (insurance/services)
 * - Trivago (hotel comparison)
 * - Expedia (hotel booking)
 *
 * **When to Use:**
 * - Building a price aggregation widget
 * - Need multi-merchant comparison with external links
 * - Require legal disclaimers for external redirects
 * - Need filtering/sorting/price alerts
 *
 * **NOT for:**
 * - Simple 2-4 item comparison (use CompareLayout)
 * - Generic intent-based comparison (use CompareLayout)
 *
 * @see CompareLayout - Simple side-by-side comparison (Intent Layer - Layer 3)
 *
 * @example
 * ```tsx
 * <ComparisonLayout
 *   results={products}
 *   query="iPhone 15 Pro"
 *   sortBy="price"
 *   onSortChange={(sort) => handleSort(sort)}
 *   filters={{ freeShipping: true, inStock: true }}
 *   onFilterChange={(filters) => handleFilters(filters)}
 *   onSetPriceAlert={(id, price) => handleAlert(id, price)}
 *   onExternalRedirect={(item) => handleRedirect(item)}
 * />
 * ```
 */

import * as React from "react";
import type {
	LayoutItemSchemaType as LayoutItem,
	LayoutItemOfferSchemaType as LayoutItemOffer,
} from "@tedix/api-contract/schemas/layout";
import { PriceCard } from "../components/comparison/price-card";
import { ProductDetailDialog } from "../components/comparison/product-detail-dialog";
import { cn } from "../lib/utils";
import { CompareBar } from "./comparison/compare-bar";
import { buildComparisonDataLlm } from "./comparison/data-llm";
import { ComparisonContent } from "./comparison/content";
import { ComparisonHeader } from "./comparison/header";
import { resolveComparisonStrings } from "./comparison/strings";
import {
	ComparisonEmptyState,
	ComparisonErrorState,
	ComparisonLoadingState,
} from "./comparison/states";
import { useComparisonItems } from "./comparison/use-comparison-items";
import { useComparisonView } from "./comparison/use-comparison-view";
import { getVerticalPriceCardProps } from "./comparison/vertical";
import type { ComparisonLayoutProps } from "./comparison/types";

export type {
	ComparisonLayoutProps,
	ComparisonStrings,
	ComparisonWidgetState,
	ListingGroup,
} from "./comparison/types";
export type { ComparisonVertical } from "./comparison/vertical";

// =============================================================================
// Component
// =============================================================================

export function ComparisonLayout<T extends LayoutItem>({
	results,
	query,
	batchMode = false,
	listingGroups,
	batchContext,
	currency = "EUR",
	locale = "en-US",
	vertical = "ecommerce",
	strings,
	sortBy = "relevance",
	filters = EMPTY_FILTERS,
	onSetPriceAlert,
	onExternalRedirect,
	onRequestDetail,
	selectedIds = EMPTY_SELECTED_IDS,
	onSelectionChange,
	renderResultCard,
	renderCompareTable,
	renderPriceAlert,
	allowFullscreen = true,
	className,
	isLoading = false,
	error,
	isEmpty = false,
	onRetry,
	errorTitle,
	errorMessage,
	emptyTitle,
	emptyMessage,
	getItemCtaText,
	displayMode,
	onDisplayModeChange,
	onRefineSearch,
	isRefining = false,
	onRequestAIComparison,
	widgetState,
	onWidgetStateChange,
}: ComparisonLayoutProps<T>) {
	const resolvedStrings = React.useMemo(
		() => resolveComparisonStrings(strings),
		[strings],
	);
	// =============================================================================
	// ALL HOOKS MUST BE CALLED BEFORE ANY EARLY RETURNS (Rules of Hooks)
	// =============================================================================

	const {
		view,
		setView,
		selectedForCompare,
		priceAlertItem,
		targetPrice,
		setTargetPrice,
		detailItem,
		setDetailItem,
		isInFullscreen,
		handleFullscreenToggle,
		handleItemDetail,
		handleSelectForCompare,
		handleClearSelection,
		handleSetAlert,
		handleCancelAlert,
	} = useComparisonView<T>({
		selectedIds,
		sortBy,
		filters,
		widgetState,
		onWidgetStateChange,
		displayMode,
		onDisplayModeChange,
		onRequestDetail,
		onSelectionChange,
		onSetPriceAlert,
	});

	const {
		effectiveResults,
		currentItems,
		bestPrice,
		processedResults,
		processedGroups,
		totalResultsCount,
		selectedItems,
	} = useComparisonItems<T>({
		results,
		batchMode,
		listingGroups,
		filters,
		sortBy,
		selectedForCompare,
	});

	const handleExternalClick = (item: T, offer?: LayoutItemOffer) => {
		const hasExternalTarget = Boolean(offer?.url || item.url);
		if (!hasExternalTarget) return;
		// OpenAI handles external link confirmation, no need for our own flow
		if (onExternalRedirect) {
			onExternalRedirect(item, offer);
		}
	};

	// Helper to render PriceCard consistently in both inline and fullscreen modes
	// Only difference: compact=true for inline carousel, compact=false for fullscreen grid
	// For batch mode multi-row, groupBestPrice is provided for per-group "Best Price" badge
	const renderDefaultPriceCard = React.useCallback(
		(result: T, compact: boolean, groupBestPrice?: number | null) => {
			// Use per-group best price if provided (batch mode), otherwise global best price
			const effectiveBestPrice = groupBestPrice ?? bestPrice;
			return (
				<PriceCard
					result={result}
					isBestPrice={result.price?.amount === effectiveBestPrice}
					currency={currency}
					compact={compact}
					isSelected={selectedForCompare.includes(result.id)}
					onItemClick={() => handleItemDetail(result)}
					onSelect={() => handleSelectForCompare(result.id)}
					onExternalClick={
						onExternalRedirect ? () => handleExternalClick(result) : undefined
					}
					{...getVerticalPriceCardProps(vertical)}
					ctaText={getItemCtaText?.(result)}
				/>
			);
		},
		[
			bestPrice,
			currency,
			handleItemDetail,
			selectedForCompare,
			vertical,
			getItemCtaText,
			onExternalRedirect,
		],
	);

	// =============================================================================
	// EARLY RETURNS (after all hooks)
	// =============================================================================

	if (isLoading) {
		return <ComparisonLoadingState className={className} />;
	}

	if (error) {
		return (
			<ComparisonErrorState
				error={error}
				errorMessage={errorMessage}
				errorTitle={errorTitle}
				onRetry={onRetry}
				className={className}
			/>
		);
	}

	if (isEmpty || totalResultsCount === 0) {
		return (
			<ComparisonEmptyState
				emptyTitle={emptyTitle}
				emptyMessage={emptyMessage}
				className={className}
			/>
		);
	}

	return (
		<div
			data-llm={buildComparisonDataLlm({
				vertical,
				query,
				isLoading,
				batchMode,
				listingGroups,
				batchContext,
				currency,
				locale,
				totalResultsCount,
				bestPrice,
				currentItems,
				effectiveResults,
				selectedCount: selectedForCompare.length,
				view,
				selectedItems,
				priceAlertItem,
				isInFullscreen,
				filters,
			})}
			className={cn(
				"bg-background transition-all",
				// Fullscreen: fill viewport; Inline: auto-fit content (no fixed height)
				// Apps SDK guideline: "cards should auto-fit content"
				isInFullscreen ? "min-h-screen" : "w-full",
				className,
			)}
		>
			<ComparisonHeader
				totalResultsCount={totalResultsCount}
				batchMode={batchMode}
				batchContext={batchContext}
				query={query}
				onRefineSearch={onRefineSearch}
				isRefining={isRefining}
				allowFullscreen={allowFullscreen}
				isInFullscreen={isInFullscreen}
				onFullscreenToggle={handleFullscreenToggle}
			/>

			{/* Compare Bar (if items selected) */}
			{selectedForCompare.length > 0 && (
				<CompareBar
					className="border-border border-b bg-primary/10 px-4 py-2.5"
					count={selectedForCompare.length}
					strings={resolvedStrings}
					onCompare={() => setView("compare")}
					onClear={handleClearSelection}
				/>
			)}

			<ComparisonContent
				view={view}
				isInFullscreen={isInFullscreen}
				allowFullscreen={allowFullscreen}
				onFullscreenToggle={handleFullscreenToggle}
				batchMode={batchMode}
				processedGroups={processedGroups}
				processedResults={processedResults}
				renderResultCard={renderResultCard}
				renderDefaultPriceCard={renderDefaultPriceCard}
				query={query}
				selectedItems={selectedItems}
				strings={resolvedStrings}
				currency={currency}
				locale={locale}
				renderCompareTable={renderCompareTable}
				onRequestAIComparison={onRequestAIComparison}
				onBackToResults={() => setView("results")}
				priceAlertItem={priceAlertItem}
				renderPriceAlert={renderPriceAlert}
				targetPrice={targetPrice}
				onTargetPriceChange={setTargetPrice}
				onSetAlert={handleSetAlert}
				onCancelAlert={handleCancelAlert}
			/>

			{/* Product Detail Dialog - opens when clicking carousel item */}
			{!onRequestDetail && (
				<ProductDetailDialog
					item={detailItem}
					open={detailItem !== null}
					onClose={() => setDetailItem(null)}
					currency={currency}
					onExternalClick={
						onExternalRedirect
							? (item, offer) => {
									// Close dialog and trigger external redirect
									setDetailItem(null);
									onExternalRedirect(item as T, offer);
								}
							: undefined
					}
				/>
			)}

			{/* Floating Compare Bar for fullscreen mode */}
			{/* Rendered with z-[101] to appear above FullscreenGallery (z-[100]) */}
			{/* Hidden when already in compare view */}
			{isInFullscreen &&
				selectedForCompare.length > 0 &&
				view !== "compare" && (
					<CompareBar
						className="fixed right-0 bottom-0 left-0 z-[101] border-border border-t bg-background/95 px-4 py-3 backdrop-blur-sm"
						count={selectedForCompare.length}
						strings={resolvedStrings}
						onCompare={() => setView("compare")}
						onClear={handleClearSelection}
					/>
				)}
		</div>
	);
}

ComparisonLayout.displayName = "ComparisonLayout";
