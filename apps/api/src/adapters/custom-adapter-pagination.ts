import type { CustomAdapterConfig } from "@tedix/db/schema/adapters";
import type { SearchOptions } from "./base";

/** Default items limit per request */
const DEFAULT_LIMIT = 20;

/**
 * Priority: options.limit → config.limit → fallback to DEFAULT_LIMIT
 */
export function resolveLimit(
	options: SearchOptions,
	config: CustomAdapterConfig,
): number {
	return options.limit ?? config.limit ?? DEFAULT_LIMIT;
}

/**
 * Whether more results exist beyond the current page
 */
export function hasMoreResults(
	totalResults: number,
	options: SearchOptions,
	itemCount: number,
): boolean {
	const offset = options.offset ?? 0;
	return totalResults > offset + itemCount;
}
