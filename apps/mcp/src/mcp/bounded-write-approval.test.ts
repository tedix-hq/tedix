import { describe, expect, it, vi } from "vite-plus/test";
import {
	requireDestructiveToolApproval,
	callToolResultText,
} from "./governance";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import type { ServerContext } from "./server-context";
import {
	agentTransportPolicy,
	agentTransportPolicyStub,
	emptyApprovalPolicy,
} from "./organization-approval-policy.test-helper";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_META_KEY,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";

function context(authType = "external_agent") {
	return {
		server: { server: { elicitInput: vi.fn() } },
		callerIdentity:
			authType === "oauth" ? { authType, userId: "owner" } : { authType },
		app: { organizationId: "example-org" },
		appSlug: "example",
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					organizationId: "example-org",
					autonomy: { version: 1, maxRisk: "medium" },
				}),
				resolveToolApprovalGrant: vi.fn(async () => ({
					approved: false,
					grantId: null,
				})),
			},
		},
	} as unknown as ServerContext;
}

const extra = {
	_meta: {
		[MCP_CLIENT_CAPABILITIES_META_KEY]: {
			extensions: { [MCP_TASKS_EXTENSION]: {} },
		},
	},
};
const approval = buildHomeSurfaceTools().find(
	(t) => t.toolId === "home__respond_home_approval",
)!;
const notion = {
	toolId: "notion_update_page",
	title: "Update page",
	config: {
		transport: "mcp",
		mcpToolName: "notion-update-page",
		auth: { type: "connection", connectionId: "notion" },
	},
	meta: {
		"com.tedix/policy": {
			riskTier: "bounded_write",
			blastRadius: "single_resource",
			argumentPolicy: "notion_page_update",
		},
	},
};

describe("authorized bounded writes", () => {
	it.each([
		[{ title: "Renamed" }, false],
		[{ writeCapability: "read" }, true],
	] as const)(
		"keeps an agent's tool-class read declaration out of standing autonomy: %j",
		async (change, asks) => {
			const result = await requireDestructiveToolApproval(
				context(),
				{
					toolId: "tedix__update_app_tool",
					title: "Update app tool",
					config: { transport: "rpc", endpoint: "appTools/update" },
					meta: {
						"com.tedix/policy": {
							riskTier: "bounded_write",
							blastRadius: "single_resource",
						},
					},
				},
				{ readOnlyHint: false, destructiveHint: false },
				{ args: { appId: "app-1", toolId: "tool-1", ...change } },
			);
			expect(result?.isError ?? false).toBe(asks);
		},
	);

	it("allows a reviewed bounded call despite an upstream destructive hint, but preserves higher-impact floors", async () => {
		const candidate = {
			descriptor: { kind: "profile" },
			effect: {
				disposition: "allow",
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
		};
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
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
		};
		expect(
			await requireDestructiveToolApproval(
				context(),
				tool,
				{ destructiveHint: true },
				{ tenantPolicyCandidate: candidate as never },
			),
		).toBeNull();
		for (const riskTier of ["high_impact_write", "external_side_effect"]) {
			const highRisk = {
				...tool,
				meta: {
					"com.tedix/policy": {
						riskTier,
						blastRadius:
							riskTier === "high_impact_write" ? "tenant" : "external_system",
					},
				},
			};
			expect(
				(
					await requireDestructiveToolApproval(
						context(),
						highRisk,
						{ destructiveHint: true },
						{ tenantPolicyCandidate: candidate as never },
					)
				)?.isError,
			).toBe(true);
		}
	});
	it("does not let legacy autonomy waive a high-impact human boundary", async () => {
		const base = context();
		const agent = {
			...base,
			apiClient: {
				mcpGovernance: {
					resolveAgentTransportPolicy: vi.fn(async () => ({
						approvalPolicy: emptyApprovalPolicy("example-org"),
						autonomy: { version: 1, maxRisk: "high" },
					})),
					resolveToolApprovalGrant: vi.fn(async () => ({
						approved: false,
						grantId: null,
					})),
				},
			},
		} as unknown as ServerContext;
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
	it("lets a signed-in human answer a Home approval on a task-capable CLI", async () => {
		const ctx = context("oauth");
		expect(
			await requireDestructiveToolApproval(
				ctx,
				approval,
				approval.annotations,
				{ extra },
			),
		).toBeNull();
		expect(
			ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
		).not.toHaveBeenCalled();
	});
	it.each(["external_agent", "tedi", "service"])(
		"does not let %s self-approve Home",
		async (authType) => {
			expect(
				(
					await requireDestructiveToolApproval(
						context(authType),
						approval,
						approval.annotations,
						{ extra },
					)
				)?.isError,
			).toBe(true);
		},
	);
	it.each(["once", "always", "work_item"])(
		"preserves explicit %s approval policy",
		async (approvalPolicy) => {
			expect(
				(
					await requireDestructiveToolApproval(
						context("oauth"),
						{ ...approval, config: { ...approval.config, approvalPolicy } },
						approval.annotations,
						{ extra },
					)
				)?.isError,
			).toBe(true);
		},
	);
	it("classifies Home Work cancellation as a bounded history-preserving write", async () => {
		const cancel = buildHomeSurfaceTools().find(
			(t) => t.toolId === "home__cancel_work_item",
		)!;
		expect(
			await requireDestructiveToolApproval(
				context(),
				cancel,
				cancel.annotations,
				{ args: { id: "example", reason: "User requested closure" } },
			),
		).toBeNull();
	});
	it("lets an agent repair operational purpose without a human, and gates every other update", async () => {
		const update = buildHomeSurfaceTools().find(
			(t) => t.toolId === "home__update_work_item",
		)!;
		const id = "11111111-1111-4111-8111-111111111111";
		for (const args of [
			{
				id,
				workClass: "maintenance",
				purposeExceptionExpiresAt: "2026-11-20T00:00:00.000Z",
			},
			{ id, purposeExceptionExpiresAt: "2026-11-20T00:00:00.000Z" },
		])
			expect(
				await requireDestructiveToolApproval(
					context(),
					update,
					update.annotations,
					{ args },
				),
			).toBeNull();
		for (const args of [
			{ id, workClass: "maintenance", riskLevel: "low" },
			{ id, purposeExceptionExpiresAt: "soon" },
			{ id, workClass: "objective" },
			{ id, executor: "codex" },
		]) {
			const result = await requireDestructiveToolApproval(
				context(),
				update,
				update.annotations,
				{ args },
			);
			expect(result?.isError).toBe(true);
			expect(callToolResultText(result!)).toContain("Human approval required");
		}
	});
	it.each([
		{
			page_id: "example",
			command: "update_properties",
			properties: { Status: "Done" },
		},
		{
			page_id: "example",
			command: "insert_content",
			content: "Close-out note",
		},
	])(
		"requires approval for legacy argument metadata without an active tenant rule: %j",
		async (args) => {
			expect(
				await requireDestructiveToolApproval(
					context(),
					notion,
					{ destructiveHint: true },
					{ args },
				),
			).toMatchObject({ isError: true });
		},
	);
	it.each([
		{ page_id: "example", command: "replace_content", content: "Overwrite" },
		{
			page_id: "example",
			command: "update_properties",
			properties: {},
			archived: true,
		},
		{
			page_id: "example",
			command: "update_content",
			content_updates: [{ old_str: "old", new_str: "" }],
			allow_deleting_content: true,
		},
		{ page_id: "example", command: "future_unknown_command" },
	])(
		"keeps destructive and unknown Notion commands gated: %j",
		async (args) => {
			const result = await requireDestructiveToolApproval(
				context(),
				notion,
				{ destructiveHint: true },
				{ args },
			);
			expect(result?.isError).toBe(true);
			expect(callToolResultText(result!)).toContain("Human approval required");
		},
	);
	it("does not apply a Notion policy to another configured provider", async () => {
		const result = await requireDestructiveToolApproval(
			context(),
			{
				...notion,
				config: {
					...notion.config,
					auth: { type: "connection", connectionId: "other" },
				},
			},
			{ destructiveHint: true },
			{
				args: {
					page_id: "example",
					command: "update_properties",
					properties: {},
				},
			},
		);
		expect(result?.isError).toBe(true);
	});
	it("leaves unreviewed Notion writes gated", async () => {
		expect(
			(
				await requireDestructiveToolApproval(
					context(),
					{ ...notion, meta: {} },
					{ destructiveHint: true },
					{
						args: {
							page_id: "example",
							command: "update_properties",
							properties: {},
						},
					},
				)
			)?.isError,
		).toBe(true);
	});
	it("does not bypass a separately configured platform approval", async () => {
		const ctx = context();
		const candidate = {
			descriptor: { kind: "machine" },
			effect: {
				disposition: "ask",
				riskTier: "high_impact_write",
				blastRadius: "external_system",
			},
		};
		const result = await requireDestructiveToolApproval(
			ctx,
			{
				toolId: "edit",
				title: "Edit",
				config: { transport: "mcp", approvalPolicy: "always" },
			},
			{ destructiveHint: true },
			{ tenantPolicyCandidate: candidate as never },
		);
		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain("separate platform approval");
	});
	it("consumes a policy-bound replay only at the first verified provider send", async () => {
		const consume = vi
			.fn()
			.mockResolvedValue({ approved: true, approvalRequestId: "approval" });
		const ctx = {
			...context(),
			callerIdentity: {
				authType: "service",
				kernel: true,
				userId: "owner",
				organizationId: "example-org",
			},
			apiClient: { mcpGovernance: { requestOwnerToolApproval: consume } },
		} as unknown as ServerContext;
		const verify = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
		const candidate = {
			descriptor: { kind: "profile" },
			descriptorDigest: "digest",
			revisionId: "revision",
			ruleDigest: "rule",
			effect: {
				disposition: "ask",
				riskTier: "bounded_write",
				blastRadius: "single_resource",
			},
			probe: { revalidate: verify },
		};
		const result = await requireDestructiveToolApproval(
			ctx,
			{ toolId: "edit", title: "Edit", config: { transport: "mcp" } },
			null,
			{
				args: {},
				extra: { _meta: { "com.tedix/approvalRequestId": "approval" } },
				tenantPolicyCandidate: candidate as never,
			},
		);
		expect(result).toBeNull();
		expect(consume).not.toHaveBeenCalled();
		expect(await candidate.probe.revalidate()).toBe(false);
		expect(consume).not.toHaveBeenCalled();
		expect(await candidate.probe.revalidate()).toBe(true);
		expect(consume).toHaveBeenCalledOnce();
		expect(await candidate.probe.revalidate()).toBe(false);
		expect(consume).toHaveBeenCalledOnce();
	});
});

const revision = {
	toolId: "tedix__revise_os_output",
	title: "Revise output",
	config: { transport: "rpc", endpoint: "osWorkspaces/outputs/revise" },
	meta: {
		"com.tedix/policy": {
			riskTier: "bounded_write",
			blastRadius: "single_resource",
		},
	},
};
// The widget relay supports tasks, but cannot present elicitation prompts.
const widgetExtra = {
	_meta: {
		[MCP_PROTOCOL_VERSION_META_KEY]: MCP_MODERN_PROTOCOL_VERSION,
		[MCP_CLIENT_CAPABILITIES_META_KEY]: {
			extensions: { [MCP_TASKS_EXTENSION]: {} },
		},
	},
};

function widgetContext(authType = "oauth", platformAutonomy?: false) {
	return {
		server: { server: { elicitInput: vi.fn() } },
		callerIdentity: { authType, userId: "fictional-reviewer" },
		app: { organizationId: "fictional-org" },
		appSlug: "fictional-unified",
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					organizationId: "fictional-org",
					platformAutonomy,
				}),
				resolveToolApprovalGrant: vi.fn(async () => ({ approved: false })),
			},
		},
	} as unknown as ServerContext;
}

describe("widget bounded writes", () => {
	it("lets a signed-in reviewer save feedback without standing agent autonomy", async () => {
		const ctx = widgetContext();
		expect(
			await requireDestructiveToolApproval(
				ctx,
				revision,
				{ destructiveHint: false },
				{ extra: widgetExtra },
			),
		).toBeNull();
		expect(ctx.server.server.elicitInput).not.toHaveBeenCalled();
	});

	// The platform default covers the organization's own people and tedis only.
	it.each(["external_agent", "service", "anonymous"])(
		"keeps %s writes gated without autonomy",
		async (authType) => {
			expect(
				await requireDestructiveToolApproval(
					widgetContext(authType),
					revision,
					{ destructiveHint: false },
					{ extra: widgetExtra },
				),
			).not.toBeNull();
		},
	);

	it.each(["oauth", "external_agent", "tedi", "service"])(
		"keeps %s writes gated when the organization opts out",
		async (authType) => {
			expect(
				await requireDestructiveToolApproval(
					widgetContext(authType, false),
					revision,
					{ destructiveHint: false },
					{ extra: widgetExtra },
				),
			).not.toBeNull();
		},
	);

	it.each(["*", "tool:fictional-unified:tedix__revise_os_output"])(
		"preserves organization ask-for class: %s",
		async (classId) => {
			const ctx = widgetContext();
			vi.mocked(
				ctx.apiClient.mcpGovernance.resolveAgentTransportPolicy,
			).mockResolvedValue(
				agentTransportPolicy({
					organizationId: "fictional-org",
					autonomy: { version: 1, maxRisk: "medium", askForClasses: [classId] },
				}),
			);
			expect(
				await requireDestructiveToolApproval(
					ctx,
					revision,
					{ destructiveHint: false },
					{ extra: widgetExtra },
				),
			).not.toBeNull();
		},
	);

	it.each(["invite_member", "assign_role", "publish_message"])(
		"keeps protected effect %s gated",
		async (toolId) => {
			expect(
				await requireDestructiveToolApproval(
					widgetContext(),
					{ ...revision, toolId },
					{ destructiveHint: false },
					{ extra: widgetExtra },
				),
			).not.toBeNull();
		},
	);

	it("preserves destructive and unclassified write gates", async () => {
		for (const binding of [
			{
				...revision,
				toolId: "delete_os_output",
				config: { transport: "rpc", endpoint: "osWorkspaces/outputs/delete" },
			},
			{
				...revision,
				toolId: "unclassified_write",
				meta: null,
				config: { transport: "rpc", endpoint: "fictional/write" },
			},
		]) {
			expect(
				await requireDestructiveToolApproval(
					widgetContext(),
					binding,
					{ destructiveHint: binding.toolId === "delete_os_output" },
					{ extra: widgetExtra },
				),
			).not.toBeNull();
		}
	});
});
