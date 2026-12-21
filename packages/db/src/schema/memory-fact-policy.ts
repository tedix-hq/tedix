export const FACT_PRIORITIES = ["core", "active", "background"] as const;
export type FactPriority = (typeof FACT_PRIORITIES)[number];

export const FACT_VISIBILITIES = ["private", "shared", "org"] as const;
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
