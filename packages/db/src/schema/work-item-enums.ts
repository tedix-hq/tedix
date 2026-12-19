export const WORK_ITEM_DISPOSITION_VALUES = [
	"proposed",
	"accepted",
	"completed",
	"cancelled",
] as const;
export type WorkItemDisposition = (typeof WORK_ITEM_DISPOSITION_VALUES)[number];

export const WORK_ITEM_READINESS_VALUES = [
	"ready",
	"landed_verifying",
	"not_accepted",
	"purpose_blocked",
	"dependencies_blocked",
	"capability_blocked",
	"approval_blocked",
	"evaluation_required",
	"budget_blocked",
	"resource_blocked",
	"task_contract_blocked",
	"already_running",
	"not_before",
	"terminal",
] as const;
export type WorkItemReadiness = (typeof WORK_ITEM_READINESS_VALUES)[number];

export const WORK_ITEM_KIND_VALUES = [
	"coding",
	"research",
	"document",
	"design",
	"browser",
	"operations",
	"communication",
	"outbound",
	"finance",
	"legal",
	"stewardship",
	"incident",
	"other",
] as const;
export type WorkItemKind = (typeof WORK_ITEM_KIND_VALUES)[number];

export const WORK_ITEM_RISK_LEVEL_VALUES = [
	"low",
	"medium",
	"high",
	"critical",
] as const;
export type WorkItemRiskLevel = (typeof WORK_ITEM_RISK_LEVEL_VALUES)[number];

export const WORK_ITEM_PRIORITY_VALUES = [
	"urgent",
	"high",
	"normal",
	"low",
] as const;
export type WorkItemPriority = (typeof WORK_ITEM_PRIORITY_VALUES)[number];

/**
 * Why this work exists. `objective` is normal purpose-linked work. The other
 * values are explicitly time-bounded operational exceptions; they must never
 * become a permanent substitute for an objective.
 */
export const WORK_ITEM_CLASS_VALUES = [
	"objective",
	"maintenance",
	"incident",
	"hygiene",
] as const;
export type WorkItemClass = (typeof WORK_ITEM_CLASS_VALUES)[number];

export const WORK_ITEM_ACCOUNTABILITY_PRINCIPAL_TYPE_VALUES = [
	"user",
	"tedi",
	"team",
	"system",
] as const;
export type WorkItemAccountabilityPrincipalType =
	(typeof WORK_ITEM_ACCOUNTABILITY_PRINCIPAL_TYPE_VALUES)[number];

export const WORK_ACTOR_TYPE_VALUES = [
	...WORK_ITEM_ACCOUNTABILITY_PRINCIPAL_TYPE_VALUES,
	"external_agent",
] as const;
export type WorkActorType = (typeof WORK_ACTOR_TYPE_VALUES)[number];

export const WORK_ITEM_COMMENT_AUTHOR_TYPE_VALUES = [
	"user",
	"tedi",
	"external_agent",
	"system",
] as const;
export type WorkItemCommentAuthorType =
	(typeof WORK_ITEM_COMMENT_AUTHOR_TYPE_VALUES)[number];

export const WORK_ITEM_RELATION_TYPE_VALUES = [
	"blocks",
	"supersedes",
	"duplicates",
	"references",
] as const;
export type WorkItemRelationType =
	(typeof WORK_ITEM_RELATION_TYPE_VALUES)[number];

/** A principal that may be assigned Work or recorded as its actual executor. */
export const WORK_EXECUTOR_TYPE_VALUES = [
	"human",
	"tedi",
	"external_agent",
	"team",
	"organization",
] as const;
export type WorkExecutorType = (typeof WORK_EXECUTOR_TYPE_VALUES)[number];
export const WORK_ITEM_EXECUTOR_TYPE_VALUES = [
	"tedi",
	"external_agent",
] as const;
export type WorkItemExecutorType =
	(typeof WORK_ITEM_EXECUTOR_TYPE_VALUES)[number];

export const WORK_ITEM_DISPATCH_STATE_VALUES = ["held", "ready"] as const;
export type WorkItemDispatchState =
	(typeof WORK_ITEM_DISPATCH_STATE_VALUES)[number];
