import {
	OrganizationApprovalRuleSchema,
	type OrganizationApprovalRule,
} from "../schemas/organization-approval-policy";

export interface OrganizationApprovalPolicy {
	organizationId: string;
	revision: number;
	rules: readonly OrganizationApprovalRule[];
}

export function organizationApprovalRisk(value: unknown): unknown {
	if (value === "read") return "low";
	if (value === "bounded_write") return "medium";
	if (value === "high_impact_write" || value === "external_side_effect")
		return "high";
	return value;
}
/**
 * Whether a rule still applies at `now`. An expired standing approval stops
 * approving and its requests go back to a person; requirements never expire.
 */
export function approvalRuleInForce(
	rule: Pick<OrganizationApprovalRule, "enabled" | "decision" | "expiresAt">,
	now: string,
): boolean {
	return (
		rule.enabled &&
		!(rule.decision === "approve" && rule.expiresAt && rule.expiresAt <= now)
	);
}

export interface OrganizationApprovalRequirement {
	key: string;
	authorityKey: string;
	ruleId: string | null;
	approverType: "user" | "tedi" | null;
	approverId: string | null;
}

/** Rule requirements are additive. Receipt authentication belongs to each subject's adapter. */
export function evaluateOrganizationApprovalPolicy(input: {
	policy: OrganizationApprovalPolicy;
	organizationId: string;
	subject: "runtime" | "work";
	actionKind: string;
	riskLevel: unknown;
	toolSlug?: string | null;
	verb?: string | null;
	explicitAuthorities?: readonly string[];
	/** ISO 8601 evaluation instant; defaults to the current time. */
	now?: string;
}) {
	const { policy } = input;
	const requirements: OrganizationApprovalRequirement[] = [];
	const baseline = new Set(
		input.subject === "work" ? input.explicitAuthorities : [],
	);
	if (
		input.subject === "work" &&
		["high", "critical"].includes(String(input.riskLevel))
	)
		baseline.add(`risk:${input.riskLevel}`);
	for (const authorityKey of baseline)
		requirements.push({
			key: authorityKey,
			authorityKey,
			ruleId: null,
			approverType: null,
			approverId: null,
		});
	let evaluated =
		policy.organizationId === input.organizationId &&
		Number.isSafeInteger(policy.revision) &&
		policy.revision >= 0;
	const matchedRuleIds: string[] = [];
	const now = input.now ?? new Date().toISOString();
	for (const candidate of policy.rules) {
		const parsed = OrganizationApprovalRuleSchema.safeParse(candidate);
		if (!parsed.success) {
			evaluated = false;
			continue;
		}
		const rule = parsed.data;
		if (
			!approvalRuleInForce(rule, now) ||
			rule.organizationId !== input.organizationId
		)
			continue;
		if (rule.subject !== "both" && rule.subject !== input.subject) continue;
		if (
			rule.actionKind !== input.actionKind &&
			!(rule.decision === "require_approval" && rule.actionKind === "*")
		)
			continue;
		// Unknown risk cannot establish that a risk-scoped requirement is inapplicable.
		if (
			rule.riskLevel &&
			!["low", "medium", "high", "critical"].includes(String(input.riskLevel))
		) {
			evaluated = false;
			continue;
		}
		if (rule.riskLevel && rule.riskLevel !== input.riskLevel) continue;
		if (
			rule.decision === "require_approval" &&
			((rule.toolSlug && input.toolSlug == null) ||
				(rule.verb && input.verb == null))
		) {
			evaluated = false;
			continue;
		}
		if (rule.toolSlug != null && rule.toolSlug !== input.toolSlug) continue;
		if (rule.verb != null && rule.verb !== input.verb) continue;
		matchedRuleIds.push(rule.id);
		if (rule.decision === "require_approval")
			requirements.push({
				key: `policy:${policy.revision}:${rule.id}`,
				authorityKey: rule.authorityKey!,
				ruleId: rule.id,
				approverType: rule.approverType,
				approverId: rule.approverId,
			});
	}
	return {
		evaluated,
		revision: policy.revision,
		matchedRuleIds,
		requirements,
		automaticApprovalAllowed: evaluated && requirements.length === 0,
	};
}
