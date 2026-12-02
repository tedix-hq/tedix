import type { OrganizationApprovalRule } from "@tedix/api-contract/schemas/organization-approval-policy";
import type { ResolveAgentTransportPolicyResponseSchema } from "@tedix/api-contract/schemas/mcp-governance";
import { vi } from "vite-plus/test";
import type { z } from "zod";

type AgentTransportPolicy = z.infer<
	typeof ResolveAgentTransportPolicyResponseSchema
>;

/** Baseline organization approval policy with no rules; automatic approval stays possible. */
export function emptyApprovalPolicy(organizationId = "org-1"): {
	organizationId: string;
	revision: number;
	rules: OrganizationApprovalRule[];
} {
	return { organizationId, revision: 0, rules: [] };
}

/**
 * Baseline `resolveAgentTransportPolicy` response: an empty organization
 * approval policy and no explicit-approval requirement. Spell out a missing or
 * malformed policy inline instead, so fail-closed cases stay visible.
 */
export function agentTransportPolicy({
	organizationId = "org-1",
	...overrides
}: Partial<AgentTransportPolicy> & {
	organizationId?: string;
} = {}): AgentTransportPolicy {
	return {
		requireExplicitApprovalPolicy: false,
		approvalPolicy: emptyApprovalPolicy(organizationId),
		...overrides,
	};
}

/** `resolveAgentTransportPolicy` mock that resolves {@link agentTransportPolicy}. */
export function agentTransportPolicyStub(
	overrides?: Parameters<typeof agentTransportPolicy>[0],
) {
	return vi.fn(async () => agentTransportPolicy(overrides));
}
