import { describe, expect, it, vi } from "vite-plus/test";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	requireDestructiveToolApproval,
	callToolResultText,
} from "./governance";
import type { ServerContext } from "./server-context";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";
import { buildAggregateTediTools } from "./aggregate-tedis";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";

function context(autonomy = true) {
	return {
		server: { server: { elicitInput: vi.fn() } },
		callerIdentity: { authType: "tedi", tediId: "tedi" },
		appSlug: "work",
		app: { organizationId: "org" },
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					organizationId: "org",
					...(autonomy ? { autonomy: { version: 1, maxRisk: "medium" } } : {}),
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
	it("does not create an approval receipt for an external-agent retry denial", async () => {
		const requestOwnerToolApproval = vi.fn();
		const base = context() as ServerContext;
		const ctx = {
			...base,
			callerIdentity: {
				authType: "external_agent",
				userId: "owner",
				externalAgentPrincipalId: "agent-1",
				externalAgentSessionId: "session-1",
			},
			apiClient: {
				...base.apiClient,
				mcpGovernance: {
					...base.apiClient.mcpGovernance,
					requestOwnerToolApproval,
				},
			},
		} as unknown as ServerContext;
		const result = await requireDestructiveToolApproval(
			ctx,
			{
				toolId: "retry_home_run",
				title: "Retry Home run",
				config: { transport: "rpc", endpoint: "kernelRuntime/retryRun" },
			},
			{ readOnlyHint: false, destructiveHint: false },
			{
				autoConfirmAgent: true,
				args: { runId: "parent-1" },
			},
		);
		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"Route this action through Home's approval flow",
		);
		expect(callToolResultText(result!)).not.toContain("Request ");
		expect(requestOwnerToolApproval).not.toHaveBeenCalled();
	});
	it.each([undefined, "always"] as const)(
		"loads org autonomy for a CLI Work admission while preserving policy=%s",
		async (approvalPolicy) => {
			const ctx = {
				...context(),
				callerIdentity: { authType: "oauth", userId: "owner" },
			} as ServerContext;
			const result = await requireDestructiveToolApproval(
				ctx,
				{
					toolId: "start_work_item_attempt",
					title: "Start Work attempt",
					meta: {
						"com.tedix/policy": {
							riskTier: "bounded_write",
							blastRadius: "single_resource",
						},
					},
					config: {
						transport: "rpc",
						endpoint: "workItems/startAttempt",
						...(approvalPolicy ? { approvalPolicy } : {}),
					},
				},
				{ readOnlyHint: false, destructiveHint: false },
				{
					extra: {
						_meta: {
							[MCP_CLIENT_CAPABILITIES_META_KEY]: {
								extensions: { [MCP_TASKS_EXTENSION]: {} },
							},
						},
					},
				},
			);
			if (approvalPolicy) expect(result?.isError).toBe(true);
			else expect(result).toBeNull();
			expect(
				ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
			).toHaveBeenCalledWith({ organizationId: "org" });
		},
	);
	// Standing consent is the permissive side; without it the gate is stricter.
	it.each([
		["once", true],
		["always", false],
	] as const)(
		"bounded writes with standing consent preserve %s policy, independently of self-confirm=%s",
		async (approvalPolicy, autoConfirmAgent) => {
			const result = await requireDestructiveToolApproval(
				context(),
				{
					toolId: "add_comment",
					title: "Add comment",
					config: { transport: "rpc", approvalPolicy },
					meta: {
						"com.tedix/policy": {
							riskTier: "bounded_write",
							blastRadius: "single_resource",
						},
					},
				},
				{ destructiveHint: false },
				{ autoConfirmAgent },
			);
			expect(result?.isError).toBe(true);
		},
	);
	it.each([
		"send_email",
		"publish_content",
		"delete_records",
		"grant_role",
		"increase_budget",
		"oauth_consent",
	])(
		"never self-confirms critical %s even with a low/medium declaration or confirmDestructive",
		async (toolId) => {
			const result = await requireDestructiveToolApproval(
				context(),
				{
					toolId,
					title: "Critical action",
					config: { transport: "rpc" },
					meta: {
						"com.tedix/policy": {
							riskTier: "bounded_write",
							blastRadius: "single_resource",
						},
					},
				},
				{ readOnlyHint: false, destructiveHint: false },
				{
					autoConfirmAgent: true,
					args: { confirmDestructive: true, reason: "agent says approved" },
				},
			);
			expect(result?.isError).toBe(true);
			expect(callToolResultText(result!)).toContain("Human approval required");
		},
	);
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
});

it.each<{
	destructiveHint: boolean;
	config: Record<string, JsonValue>;
	meta: Record<string, JsonValue>;
}>([
	{
		destructiveHint: true,
		config: { transport: "rpc" as const },
		meta: {
			"com.tedix/policy": {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
		},
	},
	{ destructiveHint: false, config: { transport: "rpc" as const }, meta: {} },
	{
		destructiveHint: false,
		config: { transport: "rpc" as const, approvalPolicy: "work_item" as const },
		meta: {
			"com.tedix/policy": {
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
		},
	},
])(
	"never lets org autonomy bypass destructive, unknown or Work-authorization gates",
	async ({ destructiveHint, config, meta }) => {
		const result = await requireDestructiveToolApproval(
			context(),
			{ toolId: "add_comment", title: "Comment", config, meta },
			{ readOnlyHint: false, destructiveHint },
			{ autoConfirmAgent: true },
		);
		expect(result?.isError).toBe(true);
	},
);
it("auto-approves explicitly classified bounded writes without a stricter gate", async () => {
	expect(
		await requireDestructiveToolApproval(
			context(),
			{
				toolId: "add_comment",
				title: "Comment",
				config: { transport: "rpc" },
				meta: {
					"com.tedix/policy": {
						riskTier: "bounded_write",
						blastRadius: "single_resource",
					},
				},
			},
			{ destructiveHint: false },
			{ autoConfirmAgent: true },
		),
	).toBeNull();
});

describe("generated tools under org standing consent", () => {
	const tools = buildAggregateTediTools(
		[
			{
				slug: "echo",
				runtimeKind: "agent",
				tediId: "tedi",
				organizationId: "org",
			},
		],
		{ MCP_URL: "https://mcp.example.test" } as CloudflareEnv,
	);
	it.each([
		"add_work_item_comment",
		"propose_skill",
		"propose_skill_workflow_improvement",
		"propose_learning_improvement",
	])("auto-approves the real bounded %s binding", async (name) => {
		const tool = tools.find(
			(candidate) => candidate.toolId === `echo__${name}`,
		)!;
		expect(tool).toBeDefined();
		expect(
			await requireDestructiveToolApproval(context(), tool, tool.annotations),
		).toBeNull();
	});
	it.each(["send_tedi_email", "reconcile_work_item_sources"])(
		"does not let preview or confirmation arguments authorize %s",
		async (name) => {
			const tool = tools.find(
				(candidate) => candidate.toolId === `echo__${name}`,
			)!;
			expect(tool).toBeDefined();
			const result = await requireDestructiveToolApproval(
				context(),
				tool,
				tool.annotations,
				{
					autoConfirmAgent: true,
					allowSyncMrtr: false,
					args: {
						dryRun: true,
						confirmDestructive: true,
						reason: "agent request",
					},
				},
			);
			expect(result?.isError).toBe(true);
		},
	);
});

it("preview and confirmation arguments cannot create authority under standing consent", async () => {
	for (const [toolId, config] of [
		["add_comment", { transport: "rpc", approvalPolicy: "always" }],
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
		expect(result).not.toBeNull();
		if (config.approvalPolicy === "always") expect(result?.isError).toBe(true);
	}
});

it("never approval policy still allows a classified, non-destructive bounded write", async () => {
	expect(
		await requireDestructiveToolApproval(
			context(),
			{
				toolId: "add_comment",
				title: "Comment",
				config: { transport: "rpc", approvalPolicy: "never" },
				meta: {
					"com.tedix/policy": {
						riskTier: "bounded_write",
						blastRadius: "single_resource",
					},
				},
			},
			{ destructiveHint: false },
			{ autoConfirmAgent: true },
		),
	).toBeNull();
});

it("unknown write risk cannot self-confirm under standing consent", async () => {
	const result = await requireDestructiveToolApproval(
		context(),
		{
			toolId: "run_operation",
			title: "Operation",
			config: { transport: "rpc" },
		},
		{ destructiveHint: false, readOnlyHint: false },
		{
			allowSyncMrtr: false,
			autoConfirmAgent: true,
			args: {
				dryRun: true,
				confirmDestructive: true,
				reason: "agent assertion",
			},
		},
	);
	expect(result?.isError).toBe(true);
});
it("retains bounded legacy writes with explicit risk metadata", async () => {
	expect(
		await requireDestructiveToolApproval(
			context(false),
			{
				toolId: "add_comment",
				title: "Comment",
				config: { transport: "rpc" },
				meta: {
					"com.tedix/policy": {
						riskTier: "bounded_write",
						blastRadius: "single_resource",
					},
				},
			},
			{ destructiveHint: false, readOnlyHint: false },
			{ autoConfirmAgent: true },
		),
	).toBeNull();
});

it("parks an admitted external agent's destructive native call for human approval", async () => {
	const base = context() as ServerContext;
	const requestOwnerToolApproval = vi.fn(async () => ({
		approved: false,
		approvalRequestId: "approval-1",
		status: "pending",
		url: "https://example.test/work?tab=needs-you&type=approvals&approval=approval-1",
	}));
	const ctx = {
		...base,
		callerIdentity: {
			authType: "external_agent",
			externalAgentPrincipalId: "agent-1",
			externalAgentSessionId: "session-1",
			externalAgentClientRecordId: "client-1",
		},
		apiClient: {
			...base.apiClient,
			mcpGovernance: {
				...base.apiClient.mcpGovernance,
				requestOwnerToolApproval,
			},
		},
	} as unknown as ServerContext;
	const args = { id: "project-1" };
	const result = await requireDestructiveToolApproval(
		ctx,
		{
			toolId: "archive_project",
			title: "Archive project",
			config: { transport: "rpc", endpoint: "projects/archive" },
		},
		{ destructiveHint: true, readOnlyHint: false },
		{ args },
	);
	expect(result?.isError).toBe(true);
	expect(callToolResultText(result!)).toContain(
		"Approving in Tedix OS runs this exact call once",
	);
	expect(requestOwnerToolApproval).toHaveBeenCalledWith(
		expect.objectContaining({
			args,
			requestingAgent: {
				principalId: "agent-1",
				sessionId: "session-1",
				clientRecordId: "client-1",
			},
			target: expect.objectContaining({ endpoint: "projects/archive" }),
		}),
	);
});
