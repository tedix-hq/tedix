import { expect, it, vi } from "vite-plus/test";
import {
	resolveToolAnnotations,
	withDerivedToolOperationalRiskPolicy,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import { assertCodeModeInnerToolAuthorized } from "./codemode-auth";
import { requireDestructiveToolApproval } from "./destructive-approval";
import type { AppTool, ServerContext } from "./server-context";
import {
	agentTransportPolicy,
	agentTransportPolicyStub,
} from "./organization-approval-policy.test-helper";

// These are the RPC/write bindings projected by tool-schema-sync into D1.
const bindings = [
	["work", "report_work_agent_session_status", "workAgentSessions/report"],
	["work", "heartbeat_work_attempt", "workItems/heartbeatAttempt"],
	["work", "add_work_item_comment", "workItems/addComment"],
	["work", "start_work_attempt", "workItems/startAttempt"],
	["work", "settle_work_attempt", "workItems/settleAttempt"],
	["os", "create_os_output", "osWorkspaces/outputs/create"],
	["os", "revise_os_output", "osWorkspaces/outputs/revise"],
] as const;

function tool(
	toolId: string,
	endpoint: string,
): Pick<AppTool, "toolId" | "title" | "config" | "writeCapability" | "meta"> {
	const config = { transport: "rpc", endpoint };
	return {
		toolId,
		title: toolId,
		config,
		writeCapability: "write",
		meta:
			withDerivedToolOperationalRiskPolicy({
				config,
				writeCapability: "write",
			}) ?? null,
	};
}

function context(authType: "oauth" | "external_agent", maxRisk = "medium") {
	return {
		server: { server: { elicitInput: vi.fn() } },
		appSlug: "connect",
		app: { organizationId: "fictional-org" },
		callerIdentity: {
			authType,
			userId: "fictional-owner",
			...(authType === "external_agent"
				? {
						externalAgentPrincipalId: "fictional-agent",
						externalAgentSessionId: "fictional-session",
					}
				: {}),
			scopes: ["mcp:work.write", "mcp:apps.write"],
		},
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					organizationId: "fictional-org",
					autonomy: { version: 1, maxRisk } as never,
				}),
				resolveToolApprovalGrant: vi.fn(async () => ({ approved: false })),
			},
		},
	} as unknown as ServerContext;
}

/** An organization that opted out of the platform-default autonomy. */
function optOut(ctx: ServerContext, autonomy?: unknown) {
	vi.mocked(
		ctx.apiClient!.mcpGovernance!.resolveAgentTransportPolicy!,
	).mockResolvedValue(
		agentTransportPolicy({
			organizationId: "fictional-org",
			...(autonomy ? { autonomy: autonomy as never } : {}),
			platformAutonomy: false,
		}),
	);
}

it("lets a runner request a platform approval without granting direct platform tool access", async () => {
	const ctx = context("external_agent");
	const proposal = {
		...tool(
			"request_work_platform_approval",
			"workItems/requestPlatformApproval",
		),
		toolTypeId: "rpc",
	};
	const sync = {
		...tool("run_tool_schema_sync", "toolSchemaSync/run"),
		toolTypeId: "rpc",
	};
	expect(() =>
		assertCodeModeInnerToolAuthorized(ctx, proposal, "tedix"),
	).not.toThrow();
	expect(() => assertCodeModeInnerToolAuthorized(ctx, sync, "tedix")).toThrow(
		"platform:admin",
	);
	expect(
		await requireDestructiveToolApproval(
			ctx,
			proposal,
			resolveToolAnnotations(proposal),
		),
	).toBeNull();
});

it.each(bindings)(
	"standing consent cannot grant missing scopes for %s.%s",
	(namespace, toolId, endpoint) => {
		const ctx = context("external_agent");
		ctx.callerIdentity!.scopes = ["mcp:work.read", "mcp:apps.read"];
		expect(() =>
			assertCodeModeInnerToolAuthorized(ctx, tool(toolId, endpoint), namespace),
		).toThrow();
	},
);

it("returns a typed refusal when Attempt authorization cannot be checked", async () => {
	const ctx = context("external_agent");
	const resolve = vi.fn(async () => {
		throw new Error("authorization backend unavailable");
	});
	Object.assign(ctx.apiClient.mcpGovernance, {
		resolveAgentLifecycleAuthorization: resolve,
	});
	const binding = tool("heartbeat_work_attempt", "workItems/heartbeatAttempt");
	const result = await requireDestructiveToolApproval(
		ctx,
		binding,
		resolveToolAnnotations(binding),
		{ args: { id: "own-work" } },
	);
	expect(resolve).toHaveBeenCalledOnce();
	expect(result).toEqual({
		isError: true,
		content: [
			{
				type: "text",
				text: "Attempt authorization is unavailable; no side effect was executed.",
			},
		],
		_meta: {
			code: "attempt_authorization_unavailable",
			details: { executed: false, retryAfterSeconds: 5 },
		},
	});
	expect(
		ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
	).not.toHaveBeenCalled();
	expect(ctx.server.server.elicitInput).not.toHaveBeenCalled();
});

it("lets a runner report its own Attempt's steps without a second fence lookup", async () => {
	for (const callerOrg of ["fictional-org", "other-org"]) {
		const ctx = context("external_agent");
		Object.assign(ctx.callerIdentity!, { organizationId: callerOrg });
		const resolve = vi.fn(async () => ({ approved: false }));
		Object.assign(ctx.apiClient.mcpGovernance, {
			resolveAgentLifecycleAuthorization: resolve,
		});
		const binding = tool(
			"append_work_attempt_steps",
			"workItems/appendAttemptSteps",
		);
		const result = await requireDestructiveToolApproval(
			ctx,
			binding,
			resolveToolAnnotations(binding),
			{
				args: { id: "own-work", attemptId: "own-attempt", steps: [] },
				allowSyncMrtr: false,
			},
		);
		if (callerOrg === "fictional-org") {
			expect(result).toBeNull();
			expect(resolve).not.toHaveBeenCalled();
		} else {
			expect(resolve).toHaveBeenCalledOnce();
		}
	}
});

it("never extends the platform default to an external agent", async () => {
	for (const optedOut of [false, true]) {
		const ctx = context("external_agent");
		vi.mocked(
			ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
		).mockResolvedValue(
			agentTransportPolicy({ organizationId: "fictional-org" }),
		);
		if (optedOut) optOut(ctx);
		Object.assign(ctx.apiClient.mcpGovernance, {
			resolveAgentLifecycleAuthorization: vi.fn(async () => ({
				approved: false,
			})),
		});
		const binding = tool("add_work_item_comment", "workItems/addComment");
		const result = await requireDestructiveToolApproval(
			ctx,
			binding,
			resolveToolAnnotations(binding),
			{ args: { id: "other-work" }, allowSyncMrtr: false },
		);
		expect(result).not.toBeNull();
	}
});

it("gives a runner its own Attempt credential without a card, and nobody else", async () => {
	for (const holder of [true, false]) {
		const ctx = context("external_agent");
		Object.assign(ctx.callerIdentity!, { organizationId: "fictional-org" });
		const resolve = vi.fn(async () => ({ approved: holder }));
		const requestOwnerToolApproval = vi.fn();
		Object.assign(ctx.apiClient.mcpGovernance, {
			resolveAgentLifecycleAuthorization: resolve,
			requestOwnerToolApproval,
		});
		const binding = tool(
			"issue_work_attempt_provider_credential",
			"workItems/issueAttemptProviderCredential",
		);
		const result = await requireDestructiveToolApproval(
			ctx,
			binding,
			resolveToolAnnotations(binding),
			{
				args: {
					id: "own-work",
					attemptId: "own-attempt",
					provider: "key/aws-bedrock",
				},
				allowSyncMrtr: false,
			},
		);
		expect(resolve).toHaveBeenCalledOnce();
		expect(requestOwnerToolApproval).not.toHaveBeenCalled();
		if (holder) expect(result).toBeNull();
		else
			expect(result?.content).toEqual([
				{
					type: "text",
					text: "Only the session holding this live Attempt can get its provider credential. No side effect was executed.",
				},
			]);
	}
});
