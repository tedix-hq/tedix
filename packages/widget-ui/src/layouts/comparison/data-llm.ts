import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { formatPrice } from "../../lib/price-utils";
import type { ComparisonFilters } from "./items";
import type { ComparisonView, ListingGroup } from "./types";
import type { ComparisonVertical } from "./vertical";

export interface ComparisonDataLlmInput<T extends LayoutItem> {
	vertical: ComparisonVertical;
	query?: string;
	isLoading: boolean;
	batchMode: boolean;
	listingGroups?: ListingGroup<T>[];
	batchContext?: string;
	currency: string;
	locale: string;
	totalResultsCount: number;
	bestPrice: number | null;
	currentItems: T[];
	effectiveResults: T[];
	selectedCount: number;
	view: ComparisonView;
	selectedItems: T[];
	priceAlertItem: T | null;
	isInFullscreen: boolean;
	filters: ComparisonFilters;
}

/** Build data-llm context for AI host model awareness (MCP Apps pattern) */
export function buildComparisonDataLlm<T extends LayoutItem>({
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
	selectedCount,
	view,
	selectedItems,
	priceAlertItem,
	isInFullscreen,
	filters,
}: ComparisonDataLlmInput<T>): string {
	const v = vertical || "comparison";
	const queryContext = query ? ` for '${query}'` : "";

	if (isLoading) return `Loading ${v} results${queryContext}`;
	if (totalResultsCount === 0) return `No ${v} results found${queryContext}`;

	const parts: string[] = [];

	// Batch mode context
	if (batchMode && listingGroups?.length) {
		const groupCount = listingGroups.length;
		const queries = listingGroups.map((g) => g.query).join(", ");
		parts.push(
			`Comparing ${groupCount} products: ${queries} (${totalResultsCount} total results)`,
		);
		if (batchContext) {
			parts.push(`Context: ${batchContext}`);
		}
		// Multi-row shows all groups at once, no "active" group
	} else {
		// Basic result count and query
		parts.push(`Viewing ${totalResultsCount} ${v} results${queryContext}`);
	}

	// Best price item info
	if (bestPrice !== null) {
		const bestPriceItem = currentItems.find(
			(r) => r.price?.amount === bestPrice,
		);
		if (bestPriceItem) {
			const priceStr = formatPrice(
				bestPrice,
				currency as Parameters<typeof formatPrice>[1],
				locale,
			);
			const sellerStr = bestPriceItem.seller?.name
				? ` at ${bestPriceItem.seller.name}`
				: "";
			parts.push(`Best price: ${priceStr}${sellerStr}`);
		}
	}

	// Total merchant count (sum of all offerCounts)
	const totalMerchants = effectiveResults.reduce(
		(sum, r) => sum + (r.offerCount || 0),
		0,
	);
	if (totalMerchants > 0) {
		parts.push(
			`${totalMerchants} total merchant${totalMerchants > 1 ? "s" : ""}`,
		);
	}

	// Selection count
	if (selectedCount > 0) {
		parts.push(
			`${selectedCount} item${selectedCount > 1 ? "s" : ""} selected for comparison`,
		);
	}

	// Active view and compare details
	if (view === "compare" && selectedItems.length > 0) {
		const titles = selectedItems.map((item) => item.title).join(", ");
		parts.push(`Currently viewing comparison table with: ${titles}`);
	} else if (view === "alert" && priceAlertItem) {
		parts.push(`Setting price alert for: ${priceAlertItem.title}`);
	} else {
		// Results view - include mode
		const mode = isInFullscreen ? "fullscreen grid" : "carousel";
		parts.push(`Currently in ${mode} view`);
	}

	// Active filters
	const activeFilters = [
		filters.freeShipping && "free shipping",
		filters.inStock && "in stock",
		filters.topRated && "top rated",
	].filter(Boolean);
	if (activeFilters.length > 0) {
		parts.push(`Filters: ${activeFilters.join(", ")}`);
	}

	return `${parts.join(". ")}.`;
}
