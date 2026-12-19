import { NEVER_PROMOTION_THRESHOLD } from "@tedix/context-core/compiler";
import { matchWordOverlapRatio } from "@tedix/context-core/text-utils";
import type { OpenRationaleRecord } from "./rationale-stores.js";

const SEMANTIC_DEDUP_THRESHOLD = 0.5;

// Exact repeats and near-duplicates both count as evidence. Allow enough
// open records per pattern to reach even the strictest promotion threshold
// before suppressing further occurrences.
export const SEMANTIC_DUP_MAX_PER_PATTERN = NEVER_PROMOTION_THRESHOLD;

export function hasReachedRationalePatternCap(
	records: readonly OpenRationaleRecord[],
	action: string,
	actionHash: string,
): boolean {
	const similarOpen = records.filter(
		(record) =>
			record.actionHash === actionHash ||
			matchWordOverlapRatio(action, record.action) >= SEMANTIC_DEDUP_THRESHOLD,
	).length;
	return similarOpen >= SEMANTIC_DUP_MAX_PER_PATTERN;
}
