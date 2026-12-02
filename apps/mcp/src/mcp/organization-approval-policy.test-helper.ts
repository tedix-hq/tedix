import type { OrganizationApprovalRule } from "@tedix/api-contract/schemas/organization-approval-policy";

/** Baseline organization approval policy with no rules; automatic approval stays possible. */
export function emptyApprovalPolicy(organizationId = "org-1"): {
	organizationId: string;
	revision: number;
	rules: OrganizationApprovalRule[];
} {
	return { organizationId, revision: 0, rules: [] };
}
