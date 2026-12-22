import { describe, expect, it, vi } from "vite-plus/test";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { requireDestructiveToolApproval } from "./destructive-approval";
import type { ServerContext } from "./server-context";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";
import { buildAggregateTediTools } from "./aggregate-tedis";

function context() {
	return {
		server: { server: { elicitInput: vi.fn() } },
		callerIdentity: { authType: "tedi", tediId: "tedi" },
		appSlug: "work",
		app: { organizationId: "org" },
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					organizationId: "org",
					autonomy: { version: 1, maxRisk: "medium" },
				}),
				resolveToolApprovalGrant: vi.fn(async () => ({
					approved: false,
					grantId: null,
				})),
			},
		},
	} as unknown as Pick<ServerContext, "server">;
}
describe("tedi autonomous actions", () => {
	it("retains human approval for high and unclassified writes", async () => {
		for (const meta of [
			{
				"com.tedix/policy": {
					riskTier: "high_impact_write",
					blastRadius: "tenant",
				},
			},
			{},
		] as Array<Record<string, JsonValue>>) {
			const result = await requireDestructiveToolApproval(
				context(),
				{
					toolId: "run_operation",
					title: "Run operation",
					config: { transport: "rpc" },
					meta,
				},
				{ destructiveHint: true },
				{ autoConfirmAgent: true },
			);
			expect(result?.isError).toBe(true);
		}
	});

	it("allows a tedi's own cron, learning and memory writes under standing autonomy", async () => {
		const tools = buildAggregateTediTools(
			[{ slug: "cto", tediId: "tedi", organizationId: "org" }],
			{ MCP_URL: "https://mcp.example.test" } as CloudflareEnv,
		);
		for (const [name, args] of [
			["manage_cron_jobs", { action: "add" }],
			["record_learning_interaction", {}],
			["attribute_learning_feedback", {}],
			["record_learning_measurement", {}],
			["evaluate_learning_improvement", {}],
			["record_entity_mention", {}],
			["review_memory_fact", {}],
		] as const) {
			const tool = tools.find(
				(candidate) => candidate.toolId === `cto__${name}`,
			);
			const result = await requireDestructiveToolApproval(
				context(),
				tool!,
				tool!.annotations,
				{ autoConfirmAgent: true, args },
			);
			expect(result, name).toBeNull();
		}
	});
});

it("preview and confirmation arguments cannot create authority under standing consent", async () => {
	for (const [toolId, config] of [
		["add_work_item_comment", { transport: "rpc", approvalPolicy: "always" }],
		["stripe:create_checkout_session", { transport: "rpc" }],
		["linkedin:create_post", { transport: "rpc" }],
	] as Array<[string, Record<string, JsonValue>]>) {
		const result = await requireDestructiveToolApproval(
			context(),
			{
				toolId,
				title: toolId,
				config,
				meta: {
					"com.tedix/policy": {
						riskTier: "bounded_write",
						blastRadius: "single_resource",
					},
				},
			},
			{ destructiveHint: false, readOnlyHint: false },
			{
				autoConfirmAgent: true,
				args: {
					dryRun: true,
					confirmDestructive: true,
					reason: "agent-supplied preview claim",
				},
			},
		);
		expect(result?.isError, toolId).toBe(true);
	}
});
