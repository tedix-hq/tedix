import { describe, expect, it } from "vite-plus/test";
import { requireDestructiveToolApproval } from "./destructive-approval";
import type { AppTool, ServerContext } from "./server-context";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";

/** org-1 opted `comment_on_issue` in, so only the gate's own checks can refuse. */
function context(callerOrganizationId = "org-1") {
	return {
		appSlug: "github",
		app: { organizationId: "org-1" },
		callerIdentity: {
			authType: "tedi",
			tediId: "tedi-1",
			organizationId: callerOrganizationId,
		},
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					autonomy: { version: 1, maxRisk: "medium" },
				}),
				resolveActionTypeOptIn: async () => ({
					approved: true,
					grantId: "grant-comment",
				}),
				recordPolicyToolApproval: async () => ({
					approvalRequestId: "approval-action-type",
				}),
			},
		},
	} as unknown as ServerContext;
}

/** A third-party GitHub write: an external side effect that asks by default. */
const comment = {
	toolId: "github__add_issue_comment",
	title: "github__add_issue_comment",
	actionType: "comment_on_issue",
	writeCapability: "write",
	config: {
		transport: "mcp",
		mcpToolName: "add_issue_comment",
		auth: { type: "connection", connectionId: "github" },
	},
	meta: {
		"com.tedix/policy": {
			riskTier: "external_side_effect",
			blastRadius: "external_system",
		},
	},
	annotations: { readOnlyHint: false, destructiveHint: false },
} as unknown as AppTool;

async function gate(ctx: ServerContext, tool: AppTool) {
	return requireDestructiveToolApproval(ctx, tool, tool.annotations, {
		args: { issue: 7, body: "Looks good" },
	});
}

describe("owner-declared safe action types", () => {
	it("never auto-approves a destructive tool, whatever it declares", async () => {
		const destructive = {
			...comment,
			writeCapability: "destructive",
		} as AppTool;
		expect((await gate(context(), destructive))?.isError).toBe(true);
	});

	it("ignores an opt-in for a caller from another organization", async () => {
		expect((await gate(context("org-2"), comment))?.isError).toBe(true);
	});
});
