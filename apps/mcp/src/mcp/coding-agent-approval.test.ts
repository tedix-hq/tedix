import { describe, expect, it, vi } from "vite-plus/test";
import {
	resolveToolAnnotations,
	withDerivedToolOperationalRiskPolicy,
} from "@tedix/api-contract/schemas/tools";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import { assertCodeModeInnerToolAuthorized } from "./codemode-auth";
import { requireDestructiveToolApproval } from "./governance";
import type { AppTool, ServerContext } from "./server-context";
import {
	agentTransportPolicy,
	agentTransportPolicyStub,
} from "./organization-approval-policy.test-helper";

// These are the RPC/write bindings projected by tool-schema-sync into D1.
const bindings = [
	["work", "report_work_agent_session_status", "workAgentSessions/report"],
	["work", "heartbeat_work_item_attempt", "workItems/heartbeatAttempt"],
	["work", "add_comment", "workItems/addComment"],
	["work", "start_work_item_attempt", "workItems/startAttempt"],
	["work", "settle_work_item_attempt", "workItems/settleAttempt"],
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

const tasks = {
	_meta: {
		[MCP_CLIENT_CAPABILITIES_META_KEY]: {
			extensions: { [MCP_TASKS_EXTENSION]: {} },
			elicitation: {},
		},
	},
};

describe.each(["oauth", "external_agent"] as const)(
	"coding writes under %s standing consent",
	(authType) => {
		it.each(bindings)(
			"allows %s.%s in native and Code Mode paths",
			async (_namespace, toolId, endpoint) => {
				const binding = tool(toolId, endpoint);
				for (const allowSyncMrtr of [true, false]) {
					const ctx = context(authType);
					expect(
						await requireDestructiveToolApproval(
							ctx,
							binding,
							resolveToolAnnotations(binding),
							{ extra: tasks, allowSyncMrtr },
						),
					).toBeNull();
					expect(
						ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
					).toHaveBeenCalledWith({ organizationId: "fictional-org" });
					expect(ctx.server.server.elicitInput).not.toHaveBeenCalled();
				}
			},
		);

		// The gate ignores the endpoint, so one binding stands for all of them.
		it("preserves always-ask and destructive gates", async () => {
			const binding = tool("add_comment", "workItems/addComment");
			for (const destructive of [true, false]) {
				const guarded = {
					...binding,
					config: {
						...binding.config,
						...(destructive ? {} : { approvalPolicy: "always" }),
					},
				};
				// The platform default never lifts a configured approval policy;
				// a destructive annotation stays gated once the org opts out.
				const ctx = context(authType);
				if (destructive && authType === "oauth") optOut(ctx);
				expect(
					await requireDestructiveToolApproval(
						ctx,
						guarded,
						{ destructiveHint: destructive, readOnlyHint: false },
						{ extra: tasks, autoConfirmAgent: true, allowSyncMrtr: false },
					),
				).not.toBeNull();
			}
		});
	},
);

it.each([undefined, tasks])(
	"uses verified external-agent identity independently of client capabilities (%s)",
	async (extra) => {
		const ctx = context("external_agent", "low");
		const binding = tool("add_comment", "workItems/addComment");
		expect(
			await requireDestructiveToolApproval(
				ctx,
				binding,
				resolveToolAnnotations(binding),
				{ extra, allowSyncMrtr: false },
			),
		).not.toBeNull();
		expect(
			ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
		).toHaveBeenCalledWith({ organizationId: "fictional-org" });
	},
);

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
	const binding = tool(
		"heartbeat_work_item_attempt",
		"workItems/heartbeatAttempt",
	);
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

it.each([undefined, { version: 1, maxRisk: "medium" }] as const)(
	"allows only verified own lifecycle writes without relying on autonomy (%s)",
	async (autonomy) => {
		for (const endpoint of [
			"workItems/heartbeatAttempt",
			"workItems/addComment",
			"workItems/settleAttempt",
			"externalAgentIdentity/recordKnowledgeCheckpoint",
			"osWorkspaces/outputs/create",
			"osWorkspaces/outputs/revise",
		]) {
			const ctx = context("external_agent");
			vi.mocked(
				ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
			).mockResolvedValue(
				agentTransportPolicy({ organizationId: "fictional-org", autonomy }),
			);
			const resolve = vi.fn(async () => ({ approved: true }));
			Object.assign(ctx.apiClient.mcpGovernance, {
				resolveAgentLifecycleAuthorization: resolve,
			});
			const binding = tool("bounded_lifecycle_write", endpoint);
			const onApprovalEvidence = vi.fn();
			expect(
				await requireDestructiveToolApproval(
					ctx,
					binding,
					resolveToolAnnotations(binding),
					{
						args: { id: "own-work" },
						allowSyncMrtr: false,
						onApprovalEvidence,
					},
				),
			).toBeNull();
			expect(onApprovalEvidence).toHaveBeenCalledWith({
				kind: "attempt_lifecycle",
				approverId: "fictional-agent",
				approvedAt: expect.any(String),
				singleUse: false,
			});
			expect(resolve).toHaveBeenCalledWith({
				organizationId: "fictional-org",
				principalId: "fictional-agent",
				sessionId: "fictional-session",
				endpoint,
				args: { id: "own-work" },
			});
		}
	},
);

it("lets an owner-host queue an internal Work follow-up in Auto", async () => {
	const ctx = context("oauth");
	Object.assign(ctx.callerIdentity!, { ownerHostSessionId: "host-session" });
	const binding = tool(
		"tedix_unified_tedix__send_work_attempt_message",
		"workItems/sendAttemptMessage",
	);
	const check = (interrupt: boolean) =>
		requireDestructiveToolApproval(
			ctx,
			binding,
			resolveToolAnnotations(binding),
			{
				args: { id: "work", body: "Check the receipt", interrupt },
				allowSyncMrtr: false,
			},
		);
	expect(await check(false)).toBeNull();
	expect(await check(true)).not.toBeNull();
	optOut(ctx);
	expect(await check(false)).not.toBeNull();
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
		const binding = tool("add_comment", "workItems/addComment");
		const result = await requireDestructiveToolApproval(
			ctx,
			binding,
			resolveToolAnnotations(binding),
			{ args: { id: "other-work" }, allowSyncMrtr: false },
		);
		expect(result).not.toBeNull();
	}
});

// Work 19e34f7d: a runner in an organization without explicit autonomy got an
// input request with no approval card and never started. Work ff98ca0e: the
// same runner's Clef tool choice was held the same way, before any Attempt.
it.each([
	["start_work_item_attempt", "workItems/startAttempt"],
	["choose_work_tool", "agentTurnTriage/chooseTool"],
] as const)(
	"lets a verified runner call %s under the platform default",
	async (toolId, endpoint) => {
		const binding = tool(toolId, endpoint);
		const start = async (
			setup: (ctx: ServerContext) => void = () => undefined,
		) => {
			const ctx = context("external_agent");
			Object.assign(ctx.callerIdentity!, { organizationId: "fictional-org" });
			vi.mocked(
				ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
			).mockResolvedValue(
				agentTransportPolicy({ organizationId: "fictional-org" }),
			);
			setup(ctx);
			return requireDestructiveToolApproval(
				ctx,
				binding,
				resolveToolAnnotations(binding),
				{ args: { id: "assigned-work" }, extra: tasks },
			);
		};
		expect(await start()).toBeNull();
		expect(await start(optOut)).not.toBeNull();
		expect(
			await start((ctx) =>
				Object.assign(ctx.callerIdentity!, { organizationId: "other-org" }),
			),
		).not.toBeNull();
	},
);

it.each([true, false])(
	"parks a runner write without organization autonomy (sync MRTR allowed: %s)",
	async (allowSyncMrtr) => {
		const ctx = context("external_agent");
		Object.assign(ctx.callerIdentity!, {
			organizationId: "fictional-org",
			externalAgentClientRecordId: "fictional-client",
		});
		vi.mocked(
			ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
		).mockResolvedValue(
			agentTransportPolicy({ organizationId: "fictional-org" }),
		);
		const approval = {
			approved: false,
			approvalRequestId: "fictional-approval",
			status: "pending",
			url: "https://example.test/work?approval=fictional-approval",
		};
		const requestOwnerToolApproval = vi.fn(async () => approval);
		Object.assign(ctx.apiClient.mcpGovernance, { requestOwnerToolApproval });
		const binding = tool("create_os_output", "osWorkspaces/outputs/create");
		const args = { title: "Fictional output" };
		const result = await requireDestructiveToolApproval(
			ctx,
			binding,
			resolveToolAnnotations(binding),
			{ args, extra: tasks, allowSyncMrtr },
		);
		expect(requestOwnerToolApproval).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				organizationId: "fictional-org",
				directUserCall: false,
				requestingAgent: {
					principalId: "fictional-agent",
					sessionId: "fictional-session",
					clientRecordId: "fictional-client",
				},
				args,
				target: expect.objectContaining({
					endpoint: "osWorkspaces/outputs/create",
				}),
			}),
		);
		expect(result?.isError).toBe(true);
		expect(result?._meta).toEqual({ "com.tedix/approval": approval });
	},
);

it.each([
	["set_runner_policy", "dispatcherHealth/setRunnerPolicy", {}],
	["run_skill_workflow", "skills/runWorkflow", { certification: true }],
] as const)(
	"opens no card for %s, which only a signed-in owner can run",
	async (toolId, endpoint, args) => {
		const ctx = context("external_agent");
		Object.assign(ctx.callerIdentity!, {
			organizationId: "fictional-org",
			externalAgentClientRecordId: "fictional-client",
		});
		vi.mocked(
			ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
		).mockResolvedValue(
			agentTransportPolicy({ organizationId: "fictional-org" }),
		);
		const requestOwnerToolApproval = vi.fn();
		Object.assign(ctx.apiClient.mcpGovernance, { requestOwnerToolApproval });
		const binding = tool(toolId, endpoint);
		const result = await requireDestructiveToolApproval(
			ctx,
			binding,
			{ readOnlyHint: false, destructiveHint: true },
			{ args: { ...args }, extra: tasks, allowSyncMrtr: false },
		);
		expect(requestOwnerToolApproval).not.toHaveBeenCalled();
		expect(result?.isError).toBe(true);
		expect(JSON.stringify(result)).toContain("signed-in organization owner");
	},
);
it("keeps unowned writes and explicit or human-reserved gates closed without autonomy", async () => {
	const ctx = context("external_agent");
	vi.mocked(
		ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
	).mockResolvedValue(
		agentTransportPolicy({ organizationId: "fictional-org" }),
	);
	const resolve = vi.fn(async () => ({ approved: false }));
	Object.assign(ctx.apiClient.mcpGovernance, {
		resolveAgentLifecycleAuthorization: resolve,
	});
	const binding = tool("add_comment", "workItems/addComment");
	expect(
		await requireDestructiveToolApproval(
			ctx,
			binding,
			resolveToolAnnotations(binding),
			{ args: { id: "other-work" }, allowSyncMrtr: false },
		),
	).not.toBeNull();
	resolve.mockResolvedValue({ approved: true });
	for (const approvalPolicy of ["always", "work_item", "once"]) {
		expect(
			await requireDestructiveToolApproval(
				ctx,
				{ ...binding, config: { ...binding.config, approvalPolicy } },
				resolveToolAnnotations(binding),
				{ args: { id: "own-work" }, allowSyncMrtr: false },
			),
		).not.toBeNull();
	}
	expect(
		await requireDestructiveToolApproval(
			ctx,
			binding,
			{ destructiveHint: true },
			{ args: { id: "own-work" }, allowSyncMrtr: false },
		),
	).not.toBeNull();
});

it.each([false, true])(
	"consults the once grant even with autonomy (approved: %s)",
	async (approved) => {
		const ctx = context("external_agent");
		vi.mocked(
			ctx.apiClient.mcpGovernance.resolveToolApprovalGrant,
		).mockResolvedValue({
			approved,
			grantId: approved ? "one-time-grant" : null,
		});
		const binding = tool("add_comment", "workItems/addComment");
		binding.config = { ...binding.config, approvalPolicy: "once" };
		const result = await requireDestructiveToolApproval(
			ctx,
			binding,
			resolveToolAnnotations(binding),
			{ allowSyncMrtr: false },
		);
		expect(result === null).toBe(approved);
		expect(
			ctx.apiClient.mcpGovernance.resolveToolApprovalGrant,
		).toHaveBeenCalledWith(expect.objectContaining({ grantKind: "once" }));
	},
);

it.each(["add_member", "assign_role", "invite_member"])(
	"does not exempt member governance for %s",
	async (toolId) => {
		const ctx = context("external_agent");
		vi.mocked(
			ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
		).mockResolvedValue(
			agentTransportPolicy({ organizationId: "fictional-org" }),
		);
		const resolve = vi.fn(async () => ({ approved: true }));
		Object.assign(ctx.apiClient.mcpGovernance, {
			resolveAgentLifecycleAuthorization: resolve,
		});
		const binding = tool(toolId, "workItems/addComment");
		expect(
			await requireDestructiveToolApproval(
				ctx,
				binding,
				resolveToolAnnotations(binding),
				{ args: { id: "own-work" }, allowSyncMrtr: false },
			),
		).not.toBeNull();
		expect(resolve).not.toHaveBeenCalled();
	},
);

it.each(["tedi", "external_agent"])(
	"keeps %s policy evidence without approval queue writes for runner bookkeeping",
	async (authType) => {
		for (const endpoint of [
			"workAgentSessions/report",
			"dispatcherHealth/report",
			"workItems/updateSpecification",
			"agentTurnTriage/recordSessionFeedback",
			"workAgentSessions/recordEvents",
			"machines/claimToolCalls",
			"workItems/addComment",
		]) {
			const ctx = context("external_agent");
			if (authType === "tedi") {
				Object.assign(ctx, {
					callerIdentity: {
						authType: "tedi",
						tediId: "fictional-tedi",
						organizationId: "fictional-org",
					},
				});
			}
			const record = vi.fn(async () => ({ approvalRequestId: "approval-1" }));
			Object.assign(ctx.apiClient.mcpGovernance, {
				recordPolicyToolApproval: record,
			});
			const binding = tool("runner_write", endpoint);
			const onApprovalEvidence = vi.fn();
			expect(
				await requireDestructiveToolApproval(
					ctx,
					binding,
					resolveToolAnnotations(binding),
					{ onApprovalEvidence },
				),
			).toBeNull();
			expect(onApprovalEvidence).toHaveBeenCalledWith(
				expect.objectContaining({
					kind: "policy",
					policy: expect.objectContaining({ ruleId: expect.any(String) }),
				}),
			);
			// A tedi's Work comment is a platform default and stays in Work
			// history; an outside agent's is an autonomy decision and keeps a row.
			expect(record).toHaveBeenCalledTimes(
				endpoint === "workItems/addComment" && authType === "external_agent"
					? 1
					: 0,
			);
		}
	},
);
