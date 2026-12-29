import type { ChangeRecordInput as LedgerInput } from "@tedix/agent-governance/types";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { expect, it, vi } from "vite-plus/test";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import { admitGatewayCall } from "./gateway-guard";
import { buildRpcToolHeaders } from "./handler-rpc-headers";
import type { ToolExecutionContext } from "./handler-types";
import { prepareToolExecution } from "./tool-execution-policy";
import type { AppTool, ServerContext } from "./server-context";

const { authority } = vi.hoisted(() => ({ authority: vi.fn() }));
vi.mock("../external-agent-aih-authority", () => ({
	resolveFreshExternalAgentAihAuthority: authority,
}));

const tool = {
	toolId: "update_settings",
	title: "Update settings",
	inputSchema: { type: "object", properties: {} },
	config: { transport: "rpc", endpoint: "organizations/update" },
	meta: { "com.tedix/policy": { requiredRole: "admin_or_owner" } },
} satisfies Pick<
	AppTool,
	"toolId" | "title" | "inputSchema" | "config" | "meta"
>;

it("binds dispatch changes while keeping equivalent gateway mounts compatible", async () => {
	const requestOwnerToolApproval = vi.fn(
		async (_input: { target: Record<string, unknown> }) => ({
			approved: false,
			status: "pending",
			approvalRequestId: "approval",
			url: "https://example.test",
		}),
	);
	const agent = {
		appId: "example-app",
		appSlug: "example",
		app: { organizationId: "example-org" },
		callerIdentity: {
			authType: "service",
			kernel: true,
			userId: "requester",
			organizationId: "example-org",
		},
		apiClient: { mcpGovernance: { requestOwnerToolApproval } },
	} as unknown as ServerContext;
	const config = {
		...tool.config,
		staticParams: { mode: "reviewed" },
		paramMap: { input: "name" },
	};
	const mounted = {
		...config,
		_sourceAppId: agent.appId,
		_sourceAuthRequired: false,
		_sourceVisibility: "public",
		_multiOrgOrganizationId: "example-org",
		_aggregateNamespace: "settings",
	};
	const args = { input: "Example" };
	for (const current of [
		config,
		mounted,
		{ ...mounted, staticParams: { mode: "other" } },
		{ ...mounted, paramMap: { input: "description" } },
	]) {
		await admitGatewayCall({
			agent,
			tool: { ...tool, config: current },
			args,
			annotations: { destructiveHint: true },
			approval: {
				args,
				extra: { _meta: { "com.tedix/approvalRequestId": "approval" } },
			},
		});
	}
	const hashes = requestOwnerToolApproval.mock.calls.map(
		([request]) => request.target.dispatchHash,
	);
	expect(hashes).toHaveLength(4);
	for (const hash of hashes) expect(hash).toMatch(/^[0-9a-f]{64}$/);
	const [direct, aggregate, changedStatic, changedMap] = hashes;
	expect(aggregate).toBe(direct);
	expect(changedStatic).not.toBe(direct);
	expect(changedMap).not.toBe(direct);
});

it("isolates verified approvers across concurrent exact-call admissions", async () => {
	const evidence = {
		approvedAt: "2026-11-19T09:00:00.000Z",
		presentedHash: "e".repeat(64),
	};
	const agent = {
		appSlug: "example",
		app: { organizationId: "org-1" },
		callerIdentity: {
			authType: "service",
			kernel: true,
			userId: "requester",
			organizationId: "org-1",
		},
		apiClient: {
			audit: {
				appendChangeRecord: (input: LedgerInput) =>
					createInMemoryAdapters().accountability.append(input),
			},
			mcpGovernance: {
				requestOwnerToolApproval: vi.fn(async ({ args }) => ({
					approved: args.allow,
					approvedUserId: args.allow ? args.approver : undefined,
					status: args.allow ? "consumed" : "pending",
					approvalRequestId: "approval",
					url: "https://example.test",
					evidence: args.allow
						? { ...evidence, approverId: args.approver }
						: undefined,
				})),
			},
		},
	} as unknown as ServerContext;
	const admissions = await Promise.all(
		[true, false, true].map((allow, i) => {
			const args = { allow, approver: `owner-${i}` };
			return admitGatewayCall({
				agent,
				tool,
				args,
				annotations: { destructiveHint: true },
				approval: {
					args,
					extra: { _meta: { "com.tedix/approvalRequestId": "approval" } },
				},
			});
		}),
	);
	expect(admissions.map((a) => a.verifiedOwnerToolUserId)).toEqual([
		"owner-0",
		undefined,
		"owner-2",
	]);
	expect(admissions[1]?.failure?.isError).toBe(true);
	expect(agent.callerIdentity?.approvedToolUserId).toBeUndefined();
	const records = await Promise.all(
		admissions.map((admission) => admission.settle({ status: "applied" })),
	);
	expect(records[1]).toBeNull();
	for (const i of [0, 2]) {
		const record = records[i]!;
		expect(record.approval).toMatchObject({
			...evidence,
			kind: "owner_request",
			approverId: `owner-${i}`,
			approvalRequestId: "approval",
			boundArgsHash: record.argsHash,
			singleUse: true,
			policy: { configHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
		});
	}
});

it("dispatches the consumed native approval as its runner, with current scopes only", async () => {
	const replayAgent = {
		principalId: "runner",
		sessionId: "runner-session",
		clientRecordId: "session:runner",
		clientId: "external-agent:runner",
		mcpServerId: "resource",
	};
	const agent = {
		env: {},
		appId: "example-app",
		appSlug: "example",
		app: { organizationId: "org-1" },
		callerIdentity: {
			authType: "service",
			kernel: true,
			userId: "owner",
			tediId: "owner-tedi",
			organizationId: "org-1",
			scopes: ["platform:admin"],
		},
		apiClient: {
			audit: {
				appendChangeRecord: (input: LedgerInput) =>
					createInMemoryAdapters().accountability.append(input),
			},
			mcpGovernance: {
				requestOwnerToolApproval: vi.fn(async () => ({
					approved: true,
					approvedUserId: "owner",
					status: "consumed",
					replayAgent,
				})),
			},
		},
	} as unknown as ServerContext;
	const write = {
		...tool,
		toolId: "add_work_item_comment",
		toolTypeId: "rpc",
		meta: null,
		writeCapability: "write",
		config: { transport: "rpc", endpoint: "workItems/addComment" },
	} as const;
	const args = { id: "work", body: "Approved comment" };
	const admit = () =>
		admitGatewayCall({
			agent,
			tool: write,
			args,
			annotations: { destructiveHint: true },
			approval: {
				args,
				extra: { _meta: { "com.tedix/approvalRequestId": "approval" } },
			},
		});
	authority.mockResolvedValueOnce({ scopes: ["mcp:work.write"] });
	const admission = await admit();
	expect(admission.failure).toBeNull();
	const prepared = prepareToolExecution(
		agent,
		write as unknown as AppTool,
		args,
		{
			homeApprovedCall: true,
			verifiedOwnerToolAgent: admission.verifiedOwnerToolAgent,
		},
	);
	const context = {
		app: agent.app,
		callerIdentity: prepared.agent.callerIdentity,
	} as ToolExecutionContext<ToolConfig>;
	const { headers } = await buildRpcToolHeaders(
		args,
		context,
		write.config!,
		"workItems/addComment",
		"rpc",
		null,
	);
	expect(headers).toMatchObject({
		"X-Tedix-Caller-Type": "mcp-edge-external-agent",
		"X-Tedix-External-Agent-Principal-Id": replayAgent.principalId,
		"X-Tedix-External-Agent-Session-Id": replayAgent.sessionId,
		"X-Tedix-External-Agent-Client-Record-Id": replayAgent.clientRecordId,
		"X-Tedix-Tedi-Scopes": expect.stringContaining("mcp:work.write"),
	});
	expect(headers["X-Tedix-Tedi-Scopes"]).not.toContain("platform:admin");
	expect(headers["X-Tedix-Tedi-Id"]).toBeUndefined();
	expect(headers["X-Tedix-Acting-User"]).toBeUndefined();
	expect(headers["X-Tedix-Approved-Tool-User"]).toBeUndefined();
	expect(agent.callerIdentity?.authType).toBe("service");
	authority.mockResolvedValueOnce({ scopes: ["mcp:work.read"] });
	expect((await admit()).failure?.isError).toBe(true);
});
