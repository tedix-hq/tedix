/**
 * How to combine results from multiple adapters
 * - parallel_all: Query all adapters in parallel, combine all results
 * - first_success: Query adapters in order, return first non-empty result
 * - merge: Query all, deduplicate and merge results
 */
export const RESULT_STRATEGY_VALUES = [
	"parallel_all",
	"first_success",
	"merge",
] as const;

export type ResultStrategy = (typeof RESULT_STRATEGY_VALUES)[number];
