import type { JsonValue } from "@tedix/api-contract/schemas/common";

export const FACT_PRIORITIES = ["core", "active", "background"] as const;
export type FactPriority = (typeof FACT_PRIORITIES)[number];

/**
 * `workspace` facts were learned in one chat (`sourceSessionId`). Only a read
 * that proves the reader can open that chat returns them.
 */
export const FACT_VISIBILITIES = [
	"private",
	"shared",
	"org",
	"workspace",
] as const;
export type FactVisibility = (typeof FACT_VISIBILITIES)[number];

export const MEMORY_SCOPES = [
	"org",
	"tedi",
	"kernel",
	"session",
	"graph",
] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_USE_POLICIES = [
	"can_use_as_instruction",
	"can_use_as_evidence",
	"requires_user_confirmation",
	"do_not_inject_automatically",
] as const;
export type MemoryUsePolicy = (typeof MEMORY_USE_POLICIES)[number];

export const MEMORY_REVIEW_STATUSES = [
	"pending",
	"confirmed",
	"evidence_only",
	"restricted",
	"stale",
	"disputed",
	"rejected",
	"superseded",
] as const;
export type MemoryReviewStatus = (typeof MEMORY_REVIEW_STATUSES)[number];

/** `notWaitingRule` for a row already read: a rule no one approved, or replaced. */
export function isUnapprovedRule(fact: {
	reviewStatus?: string | null;
	topicKey?: string | null;
}): boolean {
	return (
		(fact.reviewStatus === "pending" || fact.reviewStatus === "superseded") &&
		Boolean(fact.topicKey?.startsWith("learning-feed:"))
	);
}

/**
 * A rule as memory reads show it: the text in use, without the wordings that
 * were proposed for it, replaced or retired. Those are on the Rules page.
 */
export function withoutRuleDrafts<
	T extends { topicKey?: string | null; metadata?: unknown },
>(fact: T): T {
	const metadata = fact.metadata;
	if (
		!fact.topicKey?.startsWith("learning-feed:") ||
		!metadata ||
		typeof metadata !== "object"
	)
		return fact;
	const {
		memoryAdapterRevisions: _revisions,
		managedRule,
		learningFeed,
		...rest
	} = metadata as Record<string, JsonValue>;
	const without = (value: JsonValue, keys: string[]) =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(
					Object.entries(value).filter(([key]) => !keys.includes(key)),
				)
			: value;
	return {
		...fact,
		metadata: {
			...rest,
			...(managedRule === undefined
				? {}
				: {
						managedRule: without(managedRule, [
							"proposal",
							"replacedProposals",
						]),
					}),
			...(learningFeed === undefined
				? {}
				: { learningFeed: without(learningFeed, ["retiredTexts"]) }),
		},
	};
}
