import {
	findHighConfidencePattern,
	findOpaqueToken,
} from "./secret-egress-patterns";

const MAX_RETURNED_VALUES = 2000;
const MAX_RETURNED_VALUE_CHARS = 4096;
const MAX_RETURN_WALK_DEPTH = 12;

/**
 * Collect the strings a tool result contains that the opaque-token check would
 * flag, so the same tool may be given them back later in one execution. Only
 * flagged strings are kept: everything else already passes, and the set stays
 * small. Provider-shaped secrets are never kept.
 */
export function collectReturnedOpaqueValues(
	result: unknown,
	into: Set<string>,
	depth = 0,
): void {
	if (into.size >= MAX_RETURNED_VALUES || depth > MAX_RETURN_WALK_DEPTH) return;
	if (typeof result === "string") {
		if (
			result.length <= MAX_RETURNED_VALUE_CHARS &&
			findOpaqueToken(result, true) &&
			!findHighConfidencePattern(result)
		)
			into.add(result);
		return;
	}
	if (Array.isArray(result)) {
		for (const item of result)
			collectReturnedOpaqueValues(item, into, depth + 1);
		return;
	}
	if (typeof result !== "object" || result === null) return;
	for (const child of Object.values(result))
		collectReturnedOpaqueValues(child, into, depth + 1);
}
