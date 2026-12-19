export const HARNESS_PROMOTION_STATUS_VALUES = [
	"proposed",
	"evaluated",
	"canary",
	"active",
	"promoted",
	"rejected",
	"rolled_back",
] as const;

export const TRACE_BUNDLE_OUTCOME_VALUES = [
	"success",
	"partial",
	"failure",
	"escalated",
	"aborted",
	"unknown",
] as const;

export const HARNESS_SUBJECT_KIND_VALUES = ["tedi", "kernel"] as const;

export type HarnessPromotionStatusDb =
	(typeof HARNESS_PROMOTION_STATUS_VALUES)[number];
export type TraceBundleOutcomeDb = (typeof TRACE_BUNDLE_OUTCOME_VALUES)[number];
export type HarnessSubjectKindDb = (typeof HARNESS_SUBJECT_KIND_VALUES)[number];
