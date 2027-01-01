import { describe, expect, it, vi } from "vite-plus/test";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { requireDestructiveToolApproval } from "./destructive-approval";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import type { ServerContext } from "./server-context";
import {
	agentTransportPolicyStub,
	emptyApprovalPolicy,
} from "./organization-approval-policy.test-helper";

function context(
	callerIdentity: Record<string, unknown>,
	resolveAgentTransportPolicy: unknown = agentTransportPolicyStub({
		organizationId: "example-org",
	}),
) {
	return {
		server: { server: { elicitInput: vi.fn() } },
		callerIdentity,
		app: { organizationId: "example-org" },
		appSlug: "example",
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy,
				resolveToolApprovalGrant: vi.fn(async () => ({
					approved: false,
					grantId: null,
				})),
			},
		},
	} as unknown as ServerContext;
}

describe("authorized bounded writes", () => {
	it.each([
		{ actor: { kind: "user", id: "sender" }, identity: { userId: "sender" } },
		{
			actor: { kind: "tedi", tediId: "named-tedi" },
			identity: { tediId: "named-tedi", userId: "named-tedi" },
		},
		{ actor: { kind: "schedule", personId: "scheduler" }, identity: {} },
	])(
		"rechecks standing grants for the $actor.kind dispatch",
		async ({ actor, identity }) => {
			const agent = context({ authType: "service", kernel: true, ...identity });
			const resolver = vi
				.fn()
				.mockResolvedValueOnce({ grantId: "grant" })
				.mockResolvedValueOnce({ grantId: null });
			Object.assign(agent.apiClient!.mcpGovernance, {
				resolveWorkspaceStandingAccess: resolver,
			});
			const tool = {
				toolId: "add_record",
				title: "Add record",
				writeCapability: "write" as const,
				config: {
					transport: "external",
					endpoint: "https://example.test/records",
					workspaceStandingAction: { label: "Add a record" },
				},
				meta: {
					"com.tedix/policy": {
						declared: true,
						riskTier: "bounded_write",
						blastRadius: "single_resource",
					},
				},
			};
			const options = {
				args: { title: "Example" },
				extra: {
					_meta: {
						"tedix/workspaceStandingAccess": {
							actor,
							workspaceId: "ws",
							resourceId: "account",
							configHash: await sha256Hex(JSON.stringify(tool.config)),
							accountHash: "a".repeat(64),
							expiresAt: Date.now() + 30_000,
							proof: "f".repeat(64),
						},
					},
				},
			};
			const annotations = { readOnlyHint: false, destructiveHint: false };
			expect(
				await requireDestructiveToolApproval(agent, tool, annotations, options),
			).toBeNull();
			expect(
				await requireDestructiveToolApproval(agent, tool, annotations, options),
			).toMatchObject({ isError: true });
			expect(resolver).toHaveBeenCalledTimes(2);
			expect(
				await requireDestructiveToolApproval(agent, tool, annotations, {
					args: options.args,
				}),
			).toMatchObject({ isError: true });
			expect(resolver).toHaveBeenCalledTimes(2);
			const mismatchedAgent = {
				...agent,
				callerIdentity: { ...agent.callerIdentity!, userId: "another-user" },
			};
			expect(
				await requireDestructiveToolApproval(
					mismatchedAgent,
					tool,
					annotations,
					options,
				),
			).toMatchObject({ isError: true });
			expect(resolver).toHaveBeenCalledTimes(2);
		},
	);
	it("uses the owner grant only for the generated Home tool, not a stored copy", async () => {
		const agent = context({
			authType: "external_agent",
			organizationId: "example-org",
			externalAgentPrincipalId: "runner",
			externalAgentSessionId: "runner-session",
			externalAgentClientRecordId: "runner-client",
		});
		const generated = buildHomeSurfaceTools().find(
			(tool) => tool.toolId === "home__verify_saved_gateway",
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
			await requireDestructiveToolApproval(agent, stored, annotations, options),
		).not.toBeNull();
	});

	it("does not let legacy autonomy waive a high-impact human boundary", async () => {
		const agent = context(
			{ authType: "external_agent" },
			vi.fn(async () => ({
				approvalPolicy: emptyApprovalPolicy("example-org"),
				autonomy: { version: 1, maxRisk: "high" },
			})),
		);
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
