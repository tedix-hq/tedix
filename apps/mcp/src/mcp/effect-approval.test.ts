import { describe, expect, it, vi } from "vite-plus/test";
import { requireDestructiveToolApproval } from "./destructive-approval";
import type { AppTool, ServerContext } from "./server-context";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";

function context(callerIdentity: ServerContext["callerIdentity"]) {
	return {
		server: { server: { elicitInput: vi.fn() } },
		appSlug: "example",
		app: { organizationId: "org-1" },
		callerIdentity,
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					autonomy: { version: 1, maxRisk: "medium" },
				}),
				requestOwnerToolApproval: vi.fn(async () => ({
					approved: false,
					status: "expired",
					approvalRequestId: "approval-1",
					url: "https://os.example/work?tab=needs-you&type=approvals",
				})),
			},
		},
	} as unknown as ServerContext;
}
function tool(config: AppTool["config"]): AppTool {
	return {
		toolId: "example__action",
		title: "Action",
		config,
		meta: {},
		annotations: { destructiveHint: true },
	} as AppTool;
}
const descope = tool({
	transport: "mcp",
	mcpToolName: "auth_keys_write",
	auth: { type: "connection", connectionId: "descope" },
});

describe("effect-based gateway approval", () => {
	it("lets a tedi read Cloudflare telemetry but not delete without approval", async () => {
		const ctx = context({
			authType: "tedi",
			tediId: "tedi-cto",
			organizationId: "org-1",
		});
		const execute = {
			...tool({
				transport: "mcp",
				mcpToolName: "execute",
				auth: { type: "connection", connectionId: "cloudflare" },
			}),
			meta: {
				"com.tedix/policy": {
					riskTier: "high_impact_write",
					blastRadius: "multi_tenant",
				},
			},
		} as AppTool;
		const call = (method: string, path: string) =>
			requireDestructiveToolApproval(ctx, execute, execute.annotations, {
				args: {
					code: `async () => cloudflare.request({ method: "${method}", path: \`${path}\` })`,
				},
			});
		expect(
			await call(
				"POST",
				"/accounts/${accountId}/workers/observability/telemetry/query",
			),
		).toBeNull();
		const refused = await call("DELETE", "/zones/z/dns_records/r");
		expect(refused?.isError).toBe(true);
	});

	it("refuses an expired owner approval when the kernel replays it through the primary tedi", async () => {
		const ctx = context({
			authType: "service",
			kernel: true,
			userId: "owner-1",
			tediId: "tedi-primary-1",
		});
		const result = await requireDestructiveToolApproval(
			ctx,
			descope,
			descope.annotations,
			{
				args: { operation: "DeleteAccessKey" },
				extra: { _meta: { "com.tedix/approvalRequestId": "approval-1" } },
			},
		);
		expect(
			ctx.apiClient.mcpGovernance.requestOwnerToolApproval,
		).toHaveBeenCalledWith(
			expect.objectContaining({
				approvalRequestId: "approval-1",
				replayUserId: "owner-1",
			}),
		);
		expect(result?.isError).toBe(true);
	});
});
