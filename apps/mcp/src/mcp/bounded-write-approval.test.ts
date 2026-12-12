import { describe, expect, it, vi } from "vite-plus/test";
import { requireDestructiveToolApproval } from "./destructive-approval";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import type { ServerContext } from "./server-context";
import {
	agentTransportPolicyStub,
	emptyApprovalPolicy,
} from "./organization-approval-policy.test-helper";

function context(authType = "external_agent") {
	return {
		server: { server: { elicitInput: vi.fn() } },
		callerIdentity:
			authType === "oauth" ? { authType, userId: "owner" } : { authType },
		app: { organizationId: "example-org" },
		appSlug: "example",
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					organizationId: "example-org",
				}),
				resolveToolApprovalGrant: vi.fn(async () => ({
					approved: false,
					grantId: null,
				})),
			},
		},
	} as unknown as ServerContext;
}

describe("authorized bounded writes", () => {
	it.each(["home__send_agent_browser_message", "home__verify_saved_gateway"])(
		"uses the owner grant for the generated %s tool",
		async (toolId) => {
			const base = context();
			const agent = {
				...base,
				callerIdentity: {
					authType: "external_agent" as const,
					organizationId: "example-org",
					externalAgentPrincipalId: "runner",
					externalAgentSessionId: "runner-session",
					externalAgentClientRecordId: "runner-client",
				},
			};
			const generated = buildHomeSurfaceTools().find(
				(tool) => tool.toolId === toolId,
			)!;
			const stored = {
				...generated,
				id: "stored-tool",
				config: { transport: "rpc", endpoint: "messages/send" },
			};
			const annotations = { destructiveHint: false };
			const options = { args: {} };
			expect(
				await requireDestructiveToolApproval(
					agent,
					generated,
					annotations,
					options,
				),
			).toBeNull();
			expect(
				await requireDestructiveToolApproval(
					agent,
					stored,
					annotations,
					options,
				),
			).not.toBeNull();
		},
	);
	it("does not let legacy autonomy waive a high-impact human boundary", async () => {
		const base = context();
		const agent = {
			...base,
			apiClient: {
				mcpGovernance: {
					resolveAgentTransportPolicy: vi.fn(async () => ({
						approvalPolicy: emptyApprovalPolicy("example-org"),
						autonomy: { version: 1, maxRisk: "high" },
					})),
					resolveToolApprovalGrant: vi.fn(async () => ({
						approved: false,
						grantId: null,
					})),
				},
			},
		} as unknown as ServerContext;
		const tool = {
			toolId: "example_edit",
			title: "Edit",
			config: {
				transport: "mcp",
				mcpToolName: "edit",
				auth: { type: "connection", connectionId: "provider" },
			},
			meta: {
				"com.tedix/policy": {
					riskTier: "high_impact_write",
					blastRadius: "tenant",
				},
			},
		};
		const result = await requireDestructiveToolApproval(
			agent,
			tool,
			{ destructiveHint: false },
			{ args: {} },
		);
		expect(result?.isError).toBe(true);
	});
});
