import * as React from "react";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import {
	filterAndSortItems,
	getBestPrice,
	type ComparisonFilters,
	type ComparisonSort,
} from "./items";
import type { ListingGroup } from "./types";

interface UseComparisonItemsOptions<T extends LayoutItem> {
	results: T[];
	batchMode: boolean;
	listingGroups?: ListingGroup<T>[];
	filters: ComparisonFilters;
	sortBy: ComparisonSort;
	selectedForCompare: string[];
}

export function useComparisonItems<T extends LayoutItem>({
	results,
	batchMode,
	listingGroups,
	filters,
	sortBy,
	selectedForCompare,
}: UseComparisonItemsOptions<T>) {
	// Determine which items to use based on batch mode
	// In batch mode, we may show all items or current group's items depending on view
	const effectiveResults = React.useMemo(() => {
		if (!batchMode || !listingGroups?.length) {
			return results;
		}
		// Flatten all items from listing groups as the effective results
		return listingGroups.flatMap((group) => group.items);
	}, [batchMode, listingGroups, results]);

	// Items for the current view (all items in batch mode, results otherwise)
	// Multi-row batch mode shows all groups at once, so currentItems = all items
	const currentItems = React.useMemo(() => {
		if (batchMode && listingGroups?.length) {
			return listingGroups.flatMap((group) => group.items) as T[];
		}
		return results;
	}, [batchMode, listingGroups, results]);

	// Find best price (across current view items)
	const bestPrice = React.useMemo(
		() => getBestPrice(currentItems),
		[currentItems],
	);

	// Filter and sort results (single query mode or active group)
	const processedResults = React.useMemo(
		() => filterAndSortItems(currentItems, filters, sortBy),
		[currentItems, filters, sortBy],
	);

	// Process all groups for batch mode display
	const processedGroups = React.useMemo(() => {
		if (!batchMode || !listingGroups?.length) return [];
		return listingGroups.map((group) => ({
			...group,
			items: filterAndSortItems(group.items as T[], filters, sortBy),
		}));
	}, [batchMode, listingGroups, filters, sortBy]);

	// Total results count (for header display)
	const totalResultsCount = React.useMemo(() => {
		if (batchMode && listingGroups?.length) {
			return listingGroups.reduce((sum, g) => sum + g.items.length, 0);
		}
		return results.length;
	}, [batchMode, listingGroups, results]);

	const selectedItems = React.useMemo(
		() => effectiveResults.filter((r) => selectedForCompare.includes(r.id)),
		[effectiveResults, selectedForCompare],
	);

	return {
		effectiveResults,
		currentItems,
		bestPrice,
		processedResults,
		processedGroups,
		totalResultsCount,
		selectedItems,
	};
}
