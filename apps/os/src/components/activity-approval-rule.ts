import type { OsApprovalRule } from "@tedix/api-contract/contracts/os-approval-rules";
import { appLabel, plainToolTitle } from "@/lib/approval-titles";

/** A saved rule as one sentence: what it lets run without asking. */
export function savedRuleTitle(
	rule: Pick<OsApprovalRule, "toolSlug" | "verb" | "actionKind">,
): string {
	if (rule.toolSlug) {
		const dot = rule.toolSlug.indexOf(".");
		const app = dot > 0 ? rule.toolSlug.slice(0, dot) : null;
		const tool = dot > 0 ? rule.toolSlug.slice(dot + 1) : rule.toolSlug;
		const label = appLabel(app);
		const action = plainToolTitle(tool);
		return label && label !== "Tedix" ? `${action} in ${label}` : action;
	}
	return rule.verb
		? `Any “${rule.verb}” action`
		: `Any ${rule.actionKind.replace(/[._]/g, " ")} request`;
}

/** Whether a saved approval has passed its end date and stopped approving. */
export function ruleExpired(
	rule: Pick<OsApprovalRule, "expiresAt">,
	now: Date = new Date(),
): boolean {
	return rule.expiresAt != null && Date.parse(rule.expiresAt) <= now.getTime();
}
