import type { SearchOptions } from "./base";
import { mapSortToShopify } from "./shopify-mapping";

const MAX_PRODUCTS_PER_SEARCH = 25;
const DEFAULT_PRODUCTS_PER_SEARCH = 10;

export function resolveShopifySearchLimit(requestedLimit?: number): number {
	const limit = requestedLimit ?? DEFAULT_PRODUCTS_PER_SEARCH;
	return Number.isNaN(limit)
		? DEFAULT_PRODUCTS_PER_SEARCH
		: Math.max(1, Math.min(Math.trunc(limit), MAX_PRODUCTS_PER_SEARCH));
}

function quoteSearchFilter(value: string): string {
	return '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
}

export function buildShopifySearchVariables(
	query: string,
	options: SearchOptions,
	limit: number,
) {
	let searchQuery = query;

	if (options.minPrice !== undefined) {
		searchQuery += ` price:>${options.minPrice}`;
	}
	if (options.maxPrice !== undefined) {
		searchQuery += ` price:<${options.maxPrice}`;
	}
	if (options.brand) {
		searchQuery += ` vendor:${quoteSearchFilter(options.brand)}`;
	}
	if (options.category) {
		searchQuery += ` product_type:${quoteSearchFilter(options.category)}`;
	}
	if (options.inStock) {
		searchQuery += " available_for_sale:true";
	}

	const { sortKey, reverse } = mapSortToShopify(options.sort);
	return {
		query: searchQuery,
		first: limit,
		after: options.cursor ?? null,
		sortKey,
		reverse,
	};
}
