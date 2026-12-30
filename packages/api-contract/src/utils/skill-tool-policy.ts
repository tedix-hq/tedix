/** Only explicitly classified, non-destructive provider writes can use HTTP skill consent. */
export function isExternalSkillWrite(tool: {
	config?: { transport?: unknown; method?: unknown } | null;
	writeCapability?: string | null;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } | null;
}) {
	return (
		tool.config?.transport === "external" &&
		tool.writeCapability === "write" &&
		tool.annotations?.readOnlyHint === false &&
		tool.annotations.destructiveHint === false &&
		typeof tool.config.method === "string" &&
		["POST", "PUT", "PATCH"].includes(tool.config.method)
	);
}

export type RationaleMode = "off" | "important" | "all";

/**
 * Optional tool-annotation assertion. When set, the runner / gateway fails
 * closed if an inner MCP call hits a tool whose registered annotations
 * contradict the assertion.
 *
 * - `destructive: false` asserts NO `annotations.destructiveHint === true`
 *   tools will be invoked from this workflow.
 * - `readOnly: true` asserts ALL invoked tools must have
 *   `annotations.readOnlyHint === true`.
 *
 * `destructive: false` is the fail-closed default; `readOnly: false` means no
 * read-only assertion. A skill must opt into destructive inner tools explicitly.
 * A violation surfaces as `ANNOTATION_VIOLATION`.
 */
export interface ExpectedAnnotations {
	destructive?: boolean;
	readOnly?: boolean;
}

/**
 * Validate a tool's annotations against the manifest's `expectedAnnotations`
 * assertion. Returns null when allowed, or a violation reason string otherwise.
 */
export function checkAnnotationAssertion(
	expected: ExpectedAnnotations | undefined,
	annotations: { destructiveHint?: boolean; readOnlyHint?: boolean } | null,
): string | null {
	if (!expected) return null;
	if (expected.destructive === false && annotations?.destructiveHint === true) {
		return "tool is destructive (annotations.destructiveHint=true) but the skill manifest asserts expectedAnnotations.destructive=false";
	}
	if (expected.readOnly === true && annotations?.readOnlyHint !== true) {
		return "tool is not read-only (annotations.readOnlyHint !== true) but the skill manifest asserts expectedAnnotations.readOnly=true";
	}
	return null;
}
