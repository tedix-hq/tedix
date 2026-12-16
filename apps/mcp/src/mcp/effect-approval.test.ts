import { resolveCodeModeInnerToolScopes } from "./codemode-auth";
import { resolveWireAnnotations } from "./tool-registration-policy";
import { toolApprovalMetadata } from "./tool-risk-policy";
import { describe, expect, it, vi } from "vite-plus/test";
import { callToolResultText } from "./governance";
import { requireDestructiveToolApproval } from "./destructive-approval";
import type { AppTool, ServerContext } from "./server-context";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";
function context() {
	return {
		server: { server: { elicitInput: vi.fn() } },
		appSlug: "example",
		app: { organizationId: "org-1" },
		callerIdentity: { authType: "oauth", userId: "owner-1" },
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					autonomy: { version: 1, maxRisk: "medium" },
				}),
				requestOwnerToolApproval: vi.fn(async () => ({
					approved: false,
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
		const ctx = context();
		(ctx as { callerIdentity: unknown }).callerIdentity = {
			authType: "tedi",
			tediId: "tedi-cto",
			organizationId: "org-1",
		};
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

	describe("platform replay of an owner approval", () => {
		function replayContext(approved: boolean) {
			const ctx = context();
			// The gateway binds a kernel caller to the requester's primary tedi.
			(ctx as { callerIdentity: unknown }).callerIdentity = {
				authType: "service",
				kernel: true,
				userId: "owner-1",
				tediId: "tedi-primary-1",
			};
			vi.mocked(
				ctx.apiClient.mcpGovernance.requestOwnerToolApproval,
			).mockResolvedValue({
				approved,
				approvalRequestId: "approval-1",
				status: approved ? "consumed" : "expired",
				url: "https://os.example/work?tab=needs-you&type=approvals",
			});
			return ctx;
		}
		const replay = {
			args: { operation: "DeleteAccessKey" },
			extra: { _meta: { "com.tedix/approvalRequestId": "approval-1" } },
		};
		it("never runs an expired, rejected or already used approval", async () => {
			const ctx = replayContext(false);
			const result = await requireDestructiveToolApproval(
				ctx,
				descope,
				descope.annotations,
				replay,
			);
			expect(result?.isError).toBe(true);
			expect(callToolResultText(result!)).toContain("did not run");
		});
	});
});
