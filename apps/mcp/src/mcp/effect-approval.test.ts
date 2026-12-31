import { describe, expect, it, vi } from "vite-plus/test";
import { buildAggregateTediTools } from "./aggregate-tedis";
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	enforceNativeToolScopeGate,
	resolveWireAnnotations,
} from "./tool-registration-policy";
import { requireDestructiveToolApproval } from "./destructive-approval";
import type { AppTool, ServerContext } from "./server-context";
import {
	resolveTediProfileAuth,
	type TediProfileAuth,
} from "../tedi-profile-auth";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";

vi.mock("../tedi-profile-auth", async (load) => ({
	...(await load<object>()),
	resolveTediProfileAuth: vi.fn(),
}));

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

	it("asks a person for a tedi's own call only when a signed chat names who asked", async () => {
		const ctx = context({
			authType: "tedi",
			tediId: "tedi-1",
			userId: "machine-client-1",
			organizationId: "org-1",
			scopes: ["mcp:tools.execute"],
		});
		const request = ctx.apiClient.mcpGovernance.requestOwnerToolApproval;
		const args = { operation: "DeleteAccessKey" };
		const call = (_meta: Record<string, unknown>) =>
			requireDestructiveToolApproval(ctx, descope, descope.annotations, {
				args,
				extra: { _meta },
			});

		expect(JSON.stringify(await call({}))).toContain(
			"No approval request was created",
		);
		expect(request).not.toHaveBeenCalled();

		const parked = await call({ "tedix/workspace-viewer": "signed-viewer" });
		expect(JSON.stringify(parked)).toContain(
			"Human approval required. Request approval-1",
		);
		// The tedi's user id is its machine credential, so it is never sent.
		const sent = vi.mocked(request).mock.calls[0]![0];
		expect(sent).toMatchObject({
			requestingTedi: {
				tediId: "tedi-1",
				scopes: ["mcp:tools.execute"],
				workspaceViewer: "signed-viewer",
			},
			directUserCall: false,
			args,
		});
		expect(sent.userId).toBeUndefined();
	});

	it("runs an approved tedi call only as that tedi, with access it still has", async () => {
		const ctx = context({
			authType: "service",
			kernel: true,
			userId: "owner-1",
			tediId: "tedi-primary-1",
		});
		Object.assign(ctx, {
			env: {},
			appMetadata: {
				mcpConfig: {
					toolScopes: { [descope.toolId]: ["connections.execute"] },
				},
			},
		});
		vi.mocked(
			ctx.apiClient.mcpGovernance.requestOwnerToolApproval,
		).mockResolvedValue({
			approved: true,
			status: "consumed",
			approvalRequestId: "approval-1",
			approvedUserId: "owner-2",
			url: "https://os.example/work",
			replayTedi: {
				tediId: "tedi-1",
				scopes: ["connections.execute", "connections.admin", "mcp:tedis.write"],
			},
		});
		const live = {
			status: "active" as const,
			orgId: "org-1",
			selfSkillTediSlug: "mail",
			scopes: [
				"connections.execute",
				"connections.admin",
				"mcp:settings.admin",
			],
		};
		const replay = async (profile: TediProfileAuth) => {
			vi.mocked(resolveTediProfileAuth).mockResolvedValueOnce(profile);
			const ranAs = vi.fn();
			const refusal = await requireDestructiveToolApproval(
				ctx,
				descope,
				descope.annotations,
				{
					args: { operation: "DeleteAccessKey" },
					extra: { _meta: { "com.tedix/approvalRequestId": "approval-1" } },
					onOwnerToolAgentVerified: ranAs,
				},
			);
			return { refusal, ranAs };
		};

		const ok = await replay(live);
		expect(ok.refusal).toBeNull();
		expect(ok.ranAs).toHaveBeenCalledExactlyOnceWith({
			authType: "tedi",
			tediId: "tedi-1",
			organizationId: "org-1",
			selfSkillTediSlug: "mail",
			scopes: ["connections.execute", "connections.admin"],
		});
		for (const profile of [
			{ ...live, scopes: ["mcp:tedis.write"] },
			{ ...live, orgId: "org-2" },
			{ ...live, selfSkillTediSlug: undefined },
			{ status: "missing" as const },
		]) {
			const refused = await replay(profile as TediProfileAuth);
			expect(refused.refusal?.isError).toBe(true);
			expect(refused.ranAs).not.toHaveBeenCalled();
		}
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

it("dispatches an approved computer command once with only the runtime exec scope", async () => {
	const execute = vi.fn(async (_url: unknown, init: RequestInit) => {
		const call = JSON.parse(String(init.body));
		return Response.json({
			jsonrpc: "2.0",
			id: call.id,
			result: {
				resultType: "complete",
				content: [],
				structuredContent: { status: "succeeded" },
			},
		});
	});
	const env = {
		MCP_URL: "https://mcp.tedix.dev",
		TEDI_SERVICE: { fetch: execute },
	} as unknown as CloudflareEnv;
	const command = buildAggregateTediTools(
		[{ slug: "cto", organizationId: "org-1" }],
		env,
	).find((entry) => entry.toolId === "cto__run_computer_command")!;
	const args = { command: "printf ok" };
	const approvals = vi
		.fn()
		.mockResolvedValueOnce({
			approved: true,
			status: "consumed",
			approvalRequestId: "approval-1",
			approvedUserId: "owner-1",
		})
		.mockResolvedValue({
			approved: false,
			status: "expired",
			approvalRequestId: "approval-1",
		});
	const call = async (
		identity: NonNullable<ServerContext["callerIdentity"]>,
		approvalId?: string,
	) => {
		const agent = {
			...context(identity),
			env,
			appMetadata: {
				mcpConfig: { toolScopes: { [command.toolId]: ["mcp:tedis.write"] } },
			},
		} as ServerContext;
		agent.apiClient.mcpGovernance.requestOwnerToolApproval = approvals;
		const scopeDenial = enforceNativeToolScopeGate(agent, command, { args });
		if (scopeDenial) return scopeDenial;

		const refusal = await requireDestructiveToolApproval(
			agent,
			command,
			resolveWireAnnotations(command),
			{
				args,
				extra: {
					_meta: approvalId
						? { "com.tedix/approvalRequestId": approvalId }
						: {},
				},
			},
		);
		if (refusal) return refusal;

		const ctx: ToolExecutionContext<ToolConfig> = {
			env,
			app: agent.app,
			appId: "app-1",
			appCapabilities: {},
			toolId: command.toolId,
			requestId: "command-approval",
			config: command.config as unknown as ToolConfig,
			callerIdentity: identity,
		};
		return new ToolHandler().execute(args, ctx);
	};
	const user = {
		authType: "oauth",
		userId: "owner-1",
		organizationId: "org-1",
		scopes: ["mcp:tedis.write"],
	} satisfies NonNullable<ServerContext["callerIdentity"]>;
	const replay = {
		...user,
		authType: "service",
		kernel: true,
		scopes: [],
	} satisfies NonNullable<ServerContext["callerIdentity"]>;
	expect(
		await call({ ...user, scopes: ["mcp:tedis.read"] }, "approval-1"),
	).toMatchObject({ structuredContent: { error: "insufficient_scope" } });
	expect(approvals).not.toHaveBeenCalled();
	expect(await call(replay)).toMatchObject({ isError: true });
	expect(execute).not.toHaveBeenCalled();

	const success = await call(replay, "approval-1");
	expect(success).toMatchObject({ status: 200, data: { status: "succeeded" } });
	expect(approvals).toHaveBeenLastCalledWith(
		expect.objectContaining({
			approvalRequestId: "approval-1",
			toolId: command.toolId,
			args,
			target: expect.objectContaining({ mcpToolName: "exec" }),
		}),
	);
	expect(await call(replay, "approval-1")).toMatchObject({ isError: true });
	expect(execute).toHaveBeenCalledTimes(1);
	const [, request] = execute.mock.calls[0]!;
	expect(JSON.parse(String(request.body))).toMatchObject({
		method: "tools/call",
		params: { name: "exec", arguments: args },
	});
	const headers = new Headers(request.headers);
	expect(headers.get("X-Tedix-Mcp-Delegated-Tool")).toBe("exec");
	expect(headers.get("X-Tedix-Tedi-Scopes")).toBe("tedi:permissions.write");
	expect(replay.scopes).toEqual([]);
});
