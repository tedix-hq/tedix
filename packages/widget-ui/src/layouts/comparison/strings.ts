import type { ComparisonStrings } from "./types";

export type ResolvedComparisonStrings = Required<ComparisonStrings>;

export function resolveComparisonStrings(
	strings?: ComparisonStrings,
): ResolvedComparisonStrings {
	return {
		freeShipping: strings?.freeShipping ?? "Free Shipping",
		inStock: strings?.inStock ?? "In Stock",
		topRated: strings?.topRated ?? "Top Rated",
		clearAll: strings?.clearAll ?? "Clear all",
		compareNow: strings?.compareNow ?? "Compare Now",
		clear: strings?.clear ?? "Clear",
		backToResults: strings?.backToResults ?? "Back to Results",
		bestPrice: strings?.bestPrice ?? "Best Price",
		selectedForComparison:
			strings?.selectedForComparison ?? "{count} items selected",
		comparingItems: strings?.comparingItems ?? "Comparing {count} Items",
		askAIToCompare: strings?.askAIToCompare ?? "Ask AI host to Compare",
		noItemsSelected:
			strings?.noItemsSelected ?? "No items selected for comparison",
	};
}
