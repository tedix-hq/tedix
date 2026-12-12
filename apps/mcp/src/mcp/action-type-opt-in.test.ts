import { describe, expect, it, vi } from "vite-plus/test";
import { requireDestructiveToolApproval } from "./destructive-approval";
import type { AppTool, ServerContext } from "./server-context";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";

function context(options: {
	optedIn: string[];
	askForClasses?: string[];
	callerOrganizationId?: string;
}) {
	return {
		server: { server: { elicitInput: vi.fn() } },
		appSlug: "github",
		app: { organizationId: "org-1" },
		callerIdentity: {
			authType: "tedi",
			tediId: "tedi-1",
			organizationId: options.callerOrganizationId ?? "org-1",
		},
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					autonomy: {
						version: 1,
						maxRisk: "medium",
						...(options.askForClasses
							? { askForClasses: options.askForClasses }
							: {}),
					},
				}),
				resolveActionTypeOptIn: vi.fn(
					async ({ actionType }: { actionType: string }) =>
						options.optedIn.includes(actionType)
							? { approved: true, grantId: `grant-${actionType}` }
							: { approved: false, grantId: null },
				),
				recordPolicyToolApproval: vi.fn(async () => ({
					approvalRequestId: "approval-action-type",
				})),
			},
		},
	} as unknown as ServerContext;
}

/** A third-party GitHub write: an external side effect that asks by default. */
function githubTool(toolId: string, actionType: string | null): AppTool {
	return {
		toolId,
		title: toolId,
		actionType,
		writeCapability: "write",
		config: {
			transport: "mcp",
			mcpToolName: toolId.split("__").at(-1),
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
}

const comment = githubTool("github__add_issue_comment", "comment_on_issue");

async function gate(ctx: ServerContext, tool: AppTool) {
	return requireDestructiveToolApproval(ctx, tool, tool.annotations, {
		args: { issue: 7, body: "Looks good" },
	});
}

describe("owner-declared safe action types", () => {
	it("never auto-approves a destructive tool, whatever it declares", async () => {
		const ctx = context({ optedIn: ["comment_on_issue"] });
		const destructive = {
			...comment,
			writeCapability: "destructive",
		} as AppTool;
		expect((await gate(ctx, destructive))?.isError).toBe(true);
	});

	it("ignores an opt-in for a caller from another organization", async () => {
		const ctx = context({
			optedIn: ["comment_on_issue"],
			callerOrganizationId: "org-2",
		});
		expect((await gate(ctx, comment))?.isError).toBe(true);
		expect(
			ctx.apiClient.mcpGovernance.resolveActionTypeOptIn,
		).not.toHaveBeenCalled();
	});
});
