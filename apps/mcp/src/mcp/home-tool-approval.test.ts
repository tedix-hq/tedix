import type { ChangeRecordInput as LedgerInput } from "@tedix/agent-governance/types";
import { describe, expect, it, vi } from "vite-plus/test";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import { hashValue } from "@tedix/agent-governance/hash";
import { requireDestructiveToolApproval } from "./destructive-approval";
import * as analytics from "./utils/analytics";
import type { ServerContext } from "./server-context";
import { registerTextOnlyTool } from "./text-tool-registration";
import type { ToolCallback } from "./middleware/telemetry";
import * as toolExecution from "./tool-execution";
import { admitGatewayCall } from "./gateway-guard";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";
import { resolveMcpToolRequiredScopes } from "@tedix/mcp-shared/auth/tool-scopes";
import { fetchConnectionToken } from "./handler-connection-credentials";
import { homeApprovedToolScopes } from "./handler-egress";
import type { ToolExecutionContext } from "./handler-types";
import { prepareToolExecution } from "./tool-execution-policy";
import { bindHumanToAppTedi } from "../human-tedi-binding";
import * as tedis from "../mcp-request-tedis";
import { extractCallerIdentity } from "./caller-identity-headers";

const args = {
	kind: "sheet",
	title: "Opportunities",
	content: { rows: [["Pricing"]] },
};
const options = {
	toolName: "os.create_os_output",
	args,
	extra: { _meta: { "com.tedix/homeApprovalRequestId": "approval-1" } },
};
function context(
	resolve: ReturnType<typeof vi.fn>,
	kernel = true,
	authType = "service",
	identity: { userId?: string; approvedHomeUserId?: string } = {
		userId: "user-1",
	},
) {
	return {
		server: { server: { elicitInput: vi.fn() } },
		appSlug: "example-unified",
		app: { organizationId: "org-1" },
		callerIdentity: {
			kernel,
			authType,
			...identity,
			organizationId: "org-1",
		},
		apiClient: {
			audit: {
				appendChangeRecord: (input: LedgerInput) =>
					createInMemoryAdapters().accountability.append(input),
			},
			mcpGovernance: { resolveHomeToolApproval: resolve },
		},
	} as unknown as ServerContext;
}
describe("Home approval at MCP dispatch", () => {
	it("accepts only the exact server-verified call without another elicitation", async () => {
		const evidence = {
			approverId: "approver-1",
			approvedAt: "2026-11-19T09:00:00.000Z",
			presentedHash: "d".repeat(64),
		};
		const resolve = vi.fn().mockResolvedValue({ approved: true, evidence });
		const onApprovalEvidence = vi.fn();
		expect(
			await requireDestructiveToolApproval(
				context(resolve),
				{ toolId: "tedix__create_os_output", title: "Create output" },
				{ destructiveHint: true },
				{ ...options, onApprovalEvidence },
			),
		).toBeNull();
		// The API hashed the tray's write summary; the slot is used up.
		expect(onApprovalEvidence).toHaveBeenCalledWith({
			kind: "home_request",
			...evidence,
			approvalRequestId: "approval-1",
			boundArgsHash: await hashValue(args),
			singleUse: true,
		});
		expect(resolve).toHaveBeenCalledWith({
			organizationId: "org-1",
			userId: "user-1",
			appSlug: "example-unified",
			toolName: "os.create_os_output",
			args,
			approvalRequestId: "approval-1",
			credential: "user",
		});
	});
});

it.each([
	["the person asked for the write", { startedByPerson: true }, true, false],
	["an agent carried the person's id", {}, false, false],
	["a tedi was explicitly supplied", { startedByPerson: true }, false, true],
])(
	"delegates the claimed app connection only to its credential lookup when %s",
	async (_name, origin, ownUse, explicitTedi) => {
		const config = {
			transport: "external",
			baseUrl: "https://provider.example",
			endpoint: "/record",
			auth: {
				type: "connection",
				connectionId: "saved-provider",
				credentialScope: "hybrid",
				credentialPreference: "user-first",
			},
		} as const;
		const tool = {
			toolId: "record_test_line",
			title: "Record a line",
			toolTypeId: "tool",
			inputSchema: { type: "object" },
			config,
		} as unknown as Parameters<typeof prepareToolExecution>[1];
		const resolve = vi
			.fn()
			.mockResolvedValueOnce({ approved: true })
			.mockResolvedValueOnce({
				approved: true,
				connectionAuthorized: true,
				...origin,
			});
		const base = context(resolve);
		const primary = vi
			.spyOn(tedis, "resolvePrimaryTedi")
			.mockResolvedValue("primary");
		const request = await bindHumanToAppTedi({
			request: new Request("https://gateway.example/mcp", {
				headers: {
					"x-tedix-auth-type": "service",
					"x-tedix-auth-kernel": "true",
					"x-tedix-auth-user-id": "user-1",
					"x-tedix-auth-org-id": "org-1",
					...(explicitTedi ? { "x-tedix-auth-tedi-id": "primary" } : {}),
				},
			}),
			app: {
				id: "app-1",
				name: "Example",
				slug: base.appSlug,
				domain: null,
				organizationId: base.app.organizationId,
			},
			env: base.env,
			multiOrgSelection: null,
			logAuthAccessTiming: vi.fn(),
		});
		primary.mockRestore();
		const agent = { ...base, callerIdentity: extractCallerIdentity(request) };
		expect(agent.callerIdentity?.tediId).toBe("primary");
		const gates = {
			agent,
			tool,
			annotations: { destructiveHint: true },
			args,
			approval: options,
		};
		const denied = await admitGatewayCall(gates);
		expect(denied.failure?.isError).toBe(true);
		expect(denied.verifiedHomeConnection).toBeUndefined();
		const allowed = await admitGatewayCall(gates);
		expect(allowed.failure).toBeNull();
		const prepared = prepareToolExecution(agent, tool, args, {
			homeApprovedCall: true,
			verifiedHomeConnection: allowed.verifiedHomeConnection,
		});
		const lookup = vi.fn(async (request: Request) => {
			expect(request.url).toContain("connections/fetchOrgToken");
			expect(request.headers.get("X-Tedix-Tedi-Scopes")).toBe(
				"connections.execute",
			);
			expect(request.headers.get("X-Tedix-End-User-Id")).toBe("user-1");
			expect(request.headers.get("X-Tedix-Tedi-Id")).toBe(
				ownUse ? null : "primary",
			);
			expect(request.headers.get("X-Tedix-Caller-Type")).toBe(
				ownUse ? "mcp-edge-personal-owner" : null,
			);
			expect(await request.json()).toMatchObject({
				json: {
					providerId: "saved-provider",
					scope: "hybrid",
					preference: "user-first",
					userId: "user-1",
				},
			});
			return Response.json({ json: { accessToken: "test-token" } });
		});
		const ctx: ToolExecutionContext<ToolConfig> = {
			app: agent.app,
			appId: "app-1",
			appCapabilities: {},
			toolId: tool.toolId,
			requestId: "home-approval-test",
			config,
			env: { API_SERVICE: { fetch: lookup } } as unknown as CloudflareEnv,
			callerIdentity: prepared.agent.callerIdentity,
		};
		expect(prepared.agent.callerIdentity?.scopes).toEqual(
			agent.callerIdentity?.scopes,
		);
		expect(
			await fetchConnectionToken(
				ctx,
				"other-provider",
				"hybrid",
				undefined,
				"user-first",
			),
		).toMatchObject({ status: 403, token: null });
		expect(lookup).not.toHaveBeenCalled();
		expect(
			await fetchConnectionToken(
				ctx,
				"saved-provider",
				"hybrid",
				undefined,
				"user-first",
			),
		).toMatchObject({ token: "test-token" });
		expect(lookup).toHaveBeenCalledTimes(1);
	},
);

it.each([
	{ baseUrl: "https://{tenant}.provider.example", endpoint: "/record" },
	{ baseUrl: "https://provider.example?key=1", endpoint: "record" },
	{ baseUrl: "http://provider.example", endpoint: "record" },
	{ baseUrl: "https://provider.example", endpoint: "record?draft=1" },
	{ baseUrl: "https://provider.example", endpoint: "record/{lineId}" },
	{ endpoint: "record" },
])("refuses %j before an approval is asked for or used", async (address) => {
	const resolve = vi.fn();
	const requestOwnerToolApproval = vi.fn();
	const agent = context(resolve);
	Object.assign(agent.apiClient!.mcpGovernance!, { requestOwnerToolApproval });
	const admit = (approval: object, caller = agent) =>
		admitGatewayCall({
			agent: caller,
			tool: {
				toolId: "record_test_line",
				title: "Record a line",
				inputSchema: { type: "object" },
				config: { transport: "external", ...address },
			} as unknown as Parameters<typeof admitGatewayCall>[0]["tool"],
			annotations: { destructiveHint: true },
			args,
			approval: approval as typeof options,
		});
	const replay = await admit(options);
	const first = await admit(
		{ ...options, extra: {} },
		{
			...agent,
			callerIdentity: {
				...agent.callerIdentity!,
				kernel: false,
				authType: "user",
			},
		},
	);
	for (const refused of [replay, first]) {
		expect(refused.decision).toMatchObject({
			verdict: "deny",
			reason: "tool_address_uncallable",
		});
		expect(refused.failure?.content[0]).toMatchObject({
			text: expect.stringContaining("No approval was requested or used"),
		});
	}
	expect(resolve).not.toHaveBeenCalled();
	expect(requestOwnerToolApproval).not.toHaveBeenCalled();
});

it("delegates memory admin to every approved graph maintenance call", () => {
	const adminRoutes = [...CONTRACT_MCP_ROUTES].filter(
		([endpoint, mcp]) =>
			endpoint.startsWith("memoryGraph/graph/") &&
			mcp.scope === "mcp:memory.admin",
	);
	// The API guards these with requireGraphMaintenanceAuthority.
	expect(adminRoutes.map(([endpoint]) => endpoint)).toEqual(
		expect.arrayContaining([
			"memoryGraph/graph/sync",
			"memoryGraph/graph/maintenance",
			"memoryGraph/graph/repairRecords",
			"memoryGraph/graph/maintenanceTaskStatus",
			"memoryGraph/graph/maintenanceTaskList",
			"memoryGraph/graph/maintenanceTaskCancel",
		]),
	);
	for (const [endpoint, mcp] of adminRoutes)
		for (const readOnlyHint of [true, false])
			expect(
				homeApprovedToolScopes(
					`tedix__${mcp.tool}`,
					{ transport: "rpc", endpoint } as ToolConfig,
					"rpc",
					undefined,
					{},
					readOnlyHint,
				),
				endpoint,
			).toContain("mcp:memory.admin");
});

it.each([
	["memoryGraph/expertise", "mcp:memory.read", ["tedis:read"]],
	["memoryGraph/gaps/resolve", "mcp:memory.write", ["tedis:write"]],
	[
		"memoryEntities/listResolutionProposals",
		"mcp:memory.admin",
		["mcp:memory.admin"],
	],
	["memoryEntities/reviewResolution", "mcp:memory.admin", ["mcp:memory.admin"]],
	["osShares/shares/update", "mcp:apps.write", ["apps:write"]],
	["osShares/shares/previewChange", "mcp:apps.write", ["apps:write"]],
	["osShares/shares/invitees/list", "mcp:apps.write", ["apps:write"]],
	["osWorkspaces/workspaces/exportMemory", "mcp:apps.write", ["apps:write"]],
	[
		"osWorkspaces/workspaces/previewArchivedCleanup",
		"mcp:apps.write",
		["apps:write"],
	],
	["osWorkspaces/schedules/cancelTedi", "mcp:apps.write", []],
	["osWorkspaces/schedules/createTedi", "mcp:apps.write", ["apps:write"]],
	["osWorkspaces/schedules/updateTedi", "mcp:apps.write", ["apps:write"]],
	["osWorkspaces/schedules/createChat", "mcp:apps.write", []],
	["osWorkspaces/schedules/cancelChat", "mcp:apps.write", []],
	["osWorkspaces/gadgets/run", "mcp:apps.write", ["apps:write"]],
	[
		"osWorkspaces/executions/archiveDetachedOutputs",
		"mcp:apps.admin",
		["mcp:apps.admin"],
	],
	["skills/moveToTedi", "mcp:skills.write", ["tedis:write"]],
	["skills/runWorkflowCancel", "mcp:skills.write", ["tedis:write"]],
	["skills/runWorkflowSendEvent", "mcp:skills.write", ["tedis:write"]],
	["tediAppAssignments/mcpAccessHealth", "mcp:tedis.read", ["tedis:read"]],
	["tedis/portableGitReadAccess", "mcp:tedis.write", []],
] as const)(
	"%s declares its gateway scope and delegates only its API scopes",
	(endpoint, gatewayScope, apiScopes) => {
		const route = CONTRACT_MCP_ROUTES.get(endpoint)!;
		const toolId = `tedix__${route.tool}`;
		const config = { transport: "rpc", endpoint } as const;
		const readOnlyHint =
			route.kind === undefined ? undefined : route.kind === "read";
		expect(route.scope).toBe(gatewayScope);
		expect(
			resolveMcpToolRequiredScopes(
				{ toolId, config, toolTypeId: "rpc", annotations: { readOnlyHint } },
				"tedix",
				undefined,
				{ fallbackOnAuthenticatedAuthMode: true },
			),
		).toEqual([gatewayScope]);
		expect(
			homeApprovedToolScopes(
				toolId,
				config,
				"rpc",
				undefined,
				{},
				readOnlyHint,
			),
		).toEqual(apiScopes);
	},
);

it("delegates conversation authority only when approved cleanup preview includes conversations", () => {
	expect(
		homeApprovedToolScopes(
			"tedix__preview_archived_os_cleanup",
			{
				endpoint: "osWorkspaces/workspaces/previewArchivedCleanup",
				transport: "rpc",
			},
			"rpc",
			undefined,
			{ kinds: ["conversations"] },
			true,
		),
	).toEqual(["apps:write", "tedis:write"]);
});
