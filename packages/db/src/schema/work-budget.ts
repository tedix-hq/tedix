export const WORK_BUDGET_SCOPE_VALUES = [
	"organization",
	"project",
	"case",
	"work_item",
	"objective",
] as const;
/**
 * Envelope currency for a credit budget. The organization wallet enforces it
 * as credits are spent; `limit_micros` holds millionths of a credit. Other
 * currencies keep the per-Attempt reservation model.
 */
export const CREDIT_BUDGET_CURRENCY = "credits";
export type WorkBudgetScope = (typeof WORK_BUDGET_SCOPE_VALUES)[number];
/** stop: the wallet refuses spend past the limit. alert: spend goes on; only notices. */
export const WORK_BUDGET_MODE_VALUES = ["stop", "alert"] as const;
export type WorkBudgetMode = (typeof WORK_BUDGET_MODE_VALUES)[number];
/** Percent of a credit budget's limit at which its owner is told, once per limit. */
export const CREDIT_BUDGET_ALERT_PERCENTS = [80, 100] as const;
