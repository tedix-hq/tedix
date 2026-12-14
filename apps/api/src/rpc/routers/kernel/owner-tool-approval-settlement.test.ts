import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import type { tediApprovalRequests } from "@tedix/db/schema/approvals";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { PLATFORM_APPROVAL_TRANSPORT } from "@tedix/api-contract/schemas/work-platform-approval";
import { workApprovalScopeDigest } from "../owner-tool-call-identity";
import { resolveApprovalPrincipal } from "../tedi-approval-resolve";

const mocks = vi.hoisted(() => ({
	claim: vi.fn(),
	reclaim: vi.fn(),
	continueRun: vi.fn(),
	queue: vi.fn(),
	requeueStale: vi.fn(),
	failConsumedStale: vi.fn(),
	listDue: vi.fn(),
	record: vi.fn(),
	receipt: vi.fn(),
	audit: vi.fn(),
	member: vi.fn(),
	organization: vi.fn(),
	executor: vi.fn(),
	continueWork: vi.fn(),
	comment: vi.fn(),
	consume: vi.fn(),
	work: vi.fn(),
	previewSync: vi.fn(),
	queueSync: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/factory-state", async (load) => ({
	...(await load<object>()),
	getScopedWorkItem: mocks.work,
}));
vi.mock("../../../services/tool-schema-sync", () => ({
	runToolSchemaSync: mocks.previewSync,
}));
vi.mock("@tedix/db/queries/work-items/comments", () => ({
	recordWorkDecisionContinuation: mocks.continueWork,
	addWorkItemComment: mocks.comment,
}));
vi.mock("@tedix/db/queries/owner-tool-approval-execution", async (load) => ({
	...(await load<object>()),
	claimOwnerToolApprovalExecution: mocks.claim,
	reclaimOwnerToolApprovalExecution: mocks.reclaim,
	continueOwnerToolApprovalExecution: mocks.continueRun,
	queueOwnerToolApprovalExecution: mocks.queue,
	requeueStaleContinuableOwnerToolApprovals: mocks.requeueStale,
	failConsumedStaleOwnerToolRuns: mocks.failConsumedStale,
	listDueOwnerToolApprovals: mocks.listDue,
	recordOwnerToolApprovalExecution: mocks.record,
	consumeOwnerToolApproval: mocks.consume,
}));
vi.mock("@tedix/db/queries/approval-simulations", async (load) => ({
	...(await load<object>()),
	recordApprovalExecutionReceipt: mocks.receipt,
}));
vi.mock("@tedix/db/queries/audit", async (load) => ({
	...(await load<object>()),
	insertAuditEvent: mocks.audit,
}));
vi.mock("@tedix/db/queries/organization-members", async (load) => ({
	...(await load<object>()),
	getMemberByUserId: mocks.member,
}));
vi.mock("@tedix/db/queries/organizations", async (load) => ({
	...(await load<object>()),
	getOrganizationById: mocks.organization,
}));
import {
	MAX_OWNER_TOOL_CONTINUATION_RUNS,
	nextOwnerToolContinuation,
	ownerToolReplayAppSlug,
	parseOwnerToolCallPayload,
	retryOwnerToolCallExecution,
	runQueuedOwnerToolApprovals,
	setOwnerToolExecutorForTest,
	settleOwnerToolCallApproval,
} from "./owner-tool-approval-settlement";
import { settleHomeToolWriteApproval } from "./write-approval-settlement";
import { resolveReplayTool } from "./write-executor";

type ApprovalRow = typeof tediApprovalRequests.$inferSelect;
const context = {
	db: {},
	headers: new Headers({ Authorization: "Bearer approving-human.jwt.token" }),
	env: { MCP_URL: "https://mcp.example.test", MCP_SERVICE: { fetch: vi.fn() } },
	authType: "user",
	user: { sub: "owner-1" },
} as unknown as BaseContext;
const payload = {
	kind: "mcp_tool_call",
	initiatedByUserId: "owner-1",
	appSlug: "connect",
	toolId: "example_unified_tedix__delete_descope_aih_mcp_client",
	target: {
		transport: "rpc",
		endpoint: "descopeAih/deleteMcpClient",
		mcpToolName: null,
		providerId: null,
		configHash: "abc",
	},
	args: { id: "client-1", mcpServerId: "server-1", confirmDestructive: true },
	fingerprint: "fp-1",
};
function approval(overrides: Partial<ApprovalRow> = {}): ApprovalRow {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		tediId: "anchor",
		orgId: "org-1",
		actionType: "mcp.tool_call",
		description: "Delete descope aih mcp client",
		payload,
		status: "approved",
		createdAt: "2026-10-28T10:00:00.000Z",
		expiresAt: "2099-10-29T10:00:00.000Z",
		resolvedAt: "2026-10-28T10:48:00.000Z",
		resolvedBy: "user:owner-1",
		resolution: null,
		workflowId: null,
		...overrides,
	} as ApprovalRow;
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.claim.mockResolvedValue(true);
	mocks.reclaim.mockResolvedValue(true);
	mocks.continueRun.mockResolvedValue(true);
	mocks.queue.mockResolvedValue(true);
	mocks.requeueStale.mockResolvedValue(0);
	mocks.failConsumedStale.mockResolvedValue([]);
	mocks.listDue.mockResolvedValue([]);
	mocks.record.mockImplementation(async (_db, input) => input.execution);
	mocks.receipt.mockResolvedValue({});
	mocks.continueWork.mockResolvedValue([]);
	mocks.comment.mockResolvedValue(undefined);
	mocks.audit.mockResolvedValue(undefined);
	mocks.member.mockResolvedValue({ role: "owner", status: "active" });
	mocks.organization.mockResolvedValue({ id: "org-1", slug: "example" });
	mocks.executor.mockResolvedValue({ ok: true, data: { success: true } });
	setOwnerToolExecutorForTest(mocks.executor);
});
afterEach(() => setOwnerToolExecutorForTest(null));

describe("owner tool approval settlement", () => {
	it("requires a human platform administrator before consuming a Work call and queues only its stored arguments", async () => {
		const work = {
			id: "work-1",
			disposition: "accepted",
			version: 3,
			title: "Rename one tool",
		} as WorkItem;
		const args = {
			endpoints: ["docs/listSites"],
			mode: "projection",
			regenerateToolIds: true,
			incremental: false,
			apply: true,
		};
		const row = approval({
			payload: {
				kind: "mcp_tool_call",
				appSlug: "tedix",
				toolId: "run_tool_schema_sync",
				target: {
					transport: PLATFORM_APPROVAL_TRANSPORT,
					endpoint: "toolSchemaSync/run",
				},
				fingerprint: "fingerprint",
				requestingAgent: { principalId: "agent-1" },
				workItemId: work.id,
				requestingWorkScopeDigest: await workApprovalScopeDigest(work),
				args,
			},
		});
		const organizationUser = { ...context, organizationId: row.orgId };
		expect(() => resolveApprovalPrincipal(organizationUser, row)).toThrow(
			"platform administrator",
		);
		const platformUser: BaseContext = {
			...organizationUser,
			user: { ...context.user!, scopes: ["platform:admin"] },
			env: {
				...context.env,
				TEDIX_FLEET_AUTHORITY_MODE: "co-located",
				DB: {},
				TOOL_SCHEMA_SYNC_WORKFLOW: { create: mocks.queueSync },
			} as CloudflareEnv,
		};
		expect(() =>
			resolveApprovalPrincipal(
				{ ...platformUser, externalAgentPrincipalId: "agent-1" },
				row,
			),
		).toThrow("platform administrator");
		expect(resolveApprovalPrincipal(platformUser, row)).toBe(row.resolvedBy);
		mocks.work.mockResolvedValue(work);
		mocks.previewSync.mockResolvedValue({
			appId: "admin-app",
			mode: "projection",
			source: "rpc",
			target: "both",
			apply: false,
			total: 1,
			planned: 1,
			created: 0,
			updated: 0,
			deleted: 0,
			inSync: 0,
			skipped: 0,
			failed: 0,
			items: [
				{
					toolUuid: "tool-row",
					toolId: "list_managed_docs_sites",
					endpoint: "docs/listSites",
					status: "wouldUpdate",
					changed: [],
				},
			],
		});
		mocks.queueSync.mockResolvedValue({ id: "schema-sync-workflow" });
		mocks.consume.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

		expect(
			await settleOwnerToolCallApproval(platformUser, {
				approval: row,
				status: "approved",
			}),
		).toBe("succeeded");
		expect(
			await settleOwnerToolCallApproval(platformUser, {
				approval: row,
				status: "approved",
			}),
		).toBe("failed");
		expect(mocks.queueSync).toHaveBeenCalledExactlyOnceWith({
			params: { ...args, source: "rpc", target: "both" },
		});
		expect(mocks.executor).not.toHaveBeenCalled();
		expect(mocks.comment).toHaveBeenCalledWith(
			context.db,
			expect.objectContaining({
				workItemId: work.id,
				metadata: expect.objectContaining({
					approvedBy: row.resolvedBy,
					workflowId: "schema-sync-workflow",
				}),
			}),
		);
	});

	it("leaves an approved enrollment for the CLI to receive its one-time credential", async () => {
		const row = approval({
			payload: {
				...payload,
				target: {
					transport: "rpc",
					endpoint: "externalAgentIdentity/createPrincipal",
				},
			},
		});
		expect(
			await settleOwnerToolCallApproval(context, {
				approval: row,
				status: "approved",
			}),
		).toBe("not_applicable");
		expect(mocks.claim).not.toHaveBeenCalled();
		expect(mocks.executor).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
	});

	it.each([
		{ sub: "owner-1", scopes: [], allowed: false },
		{ sub: "other-owner", scopes: ["connections.execute"], allowed: false },
		{ sub: "owner-1", scopes: ["connections.read"], allowed: false },
		{
			sub: "owner-1",
			scopes: ["connections.execute"],
			allowed: true,
			admin: false,
		},
		{
			sub: "owner-1",
			scopes: ["connections.execute", "connections.admin"],
			allowed: true,
			admin: true,
		},
	])(
		"delegates only the requester's verified connection grant: $sub $scopes",
		async ({ sub, scopes, allowed, admin }) => {
			const row = approval({
				payload: {
					...payload,
					target: {
						transport: "mcp",
						providerId: "notion",
						mcpToolName: "notion-update-page",
					},
				},
			});
			const result = await settleOwnerToolCallApproval(
				{ ...context, user: { sub, scopes } } as BaseContext,
				{ approval: row, status: "approved" },
			);
			expect(result).toBe(allowed ? "succeeded" : "failed");
			if (allowed)
				expect(mocks.executor).toHaveBeenCalledWith(
					expect.objectContaining({
						verifiedConnectionExecute: true,
						verifiedConnectionAdmin: admin,
					}),
				);
			else {
				expect(mocks.executor).not.toHaveBeenCalled();
				expect(mocks.record).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({
						// Only the requester's own grant can send it again.
						execution: expect.objectContaining({
							retryable: false,
							actionBy: "requester",
						}),
					}),
				);
			}
		},
	);
	it.each([false, true])(
		"uses the authenticated approver token for direct and gateway approvals: %s",
		async (forwarded) => {
			const row = approval({
				resolvedBy: "user:reviewer",
				payload: {
					...payload,
					requestingAgent: { principalId: "agent" },
					target: { transport: "mcp" },
				},
			});
			await settleOwnerToolCallApproval(
				{
					...context,
					user: { sub: "reviewer", scopes: ["connections.execute"] },
					serviceBindingPrincipal: forwarded ? "mcp-edge" : undefined,
					headers: new Headers({
						Authorization: forwarded
							? "Bearer service-secret"
							: "Bearer human-token",
						"X-Tedix-Caller-Type": "mcp-edge-user",
						"X-Forwarded-Authorization": forwarded
							? "Bearer human-token"
							: "Bearer untrusted-token",
					}),
				} as BaseContext,
				{ approval: row, status: "approved" },
			);
			expect(mocks.executor).toHaveBeenCalledWith(
				expect.objectContaining({ verifiedHumanBearerToken: "human-token" }),
			);
		},
	);
	it.each([
		{
			sub: "reviewer",
			scopes: ["connections.execute"],
			authType: "user",
			allowed: true,
		},
		{ sub: "reviewer", scopes: [], authType: "user", allowed: false },
		{
			sub: "owner-1",
			scopes: ["connections.execute"],
			authType: "user",
			allowed: false,
		},
		{
			sub: "reviewer",
			scopes: ["connections.execute"],
			authType: "service-binding",
			allowed: false,
		},
		{
			sub: "reviewer",
			scopes: ["connections.execute"],
			authType: "external_agent",
			allowed: false,
		},
	])(
		"runs an agent MCP approval only under the approving human grant: $sub $authType $scopes",
		async ({ sub, scopes, authType, allowed }) => {
			const row = approval({
				resolvedBy: "user:reviewer",
				payload: {
					...payload,
					requestingAgent: { principalId: "agent" },
					requestingAttemptId: "attempt-1",
					approverUserId: "reviewer",
					target: { transport: "mcp", mcpToolName: "menu_set_items" },
				},
			});
			const result = await settleOwnerToolCallApproval(
				{ ...context, authType, user: { sub, scopes } } as BaseContext,
				{ approval: row, status: "approved" },
			);
			expect(result).toBe(allowed ? "succeeded" : "failed");
			if (allowed) {
				expect(mocks.executor).toHaveBeenCalledTimes(1);
				expect(mocks.executor).toHaveBeenCalledWith(
					expect.objectContaining({
						verifiedConnectionExecute: true,
						verifiedConnectionAdmin: false,
						verifiedHumanBearerToken: "approving-human.jwt.token",
						payload: expect.objectContaining({
							initiatedByUserId: "reviewer",
							approvalRequesterUserId: "owner-1",
							args: payload.args,
						}),
					}),
				);
				mocks.claim.mockResolvedValue(false);
				await settleOwnerToolCallApproval(context, {
					approval: row,
					status: "approved",
				});
				expect(mocks.executor).toHaveBeenCalledTimes(1);
			} else {
				expect(mocks.executor).not.toHaveBeenCalled();
				expect(mocks.record).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({
						execution: expect.objectContaining({
							error: expect.stringContaining("approving owner"),
							retryable: false,
						}),
					}),
				);
			}
		},
	);
	it.each([
		{ patch: {}, allowed: true },
		{ patch: { userRole: "member" }, allowed: false },
		{
			patch: { user: { sub: "reviewer", scope: "mcp:apps.read" } },
			allowed: false,
		},
		{
			patch: { user: { sub: "reviewer", client_id: "oauth-client" } },
			allowed: false,
		},
		{ patch: { externalAgentPrincipalId: "agent" }, allowed: false },
		{ patch: { ownerHostSessionId: "host" }, allowed: false },
		{ patch: { browserAgentSeat: {} }, allowed: false },
		{ patch: { organizationId: undefined }, allowed: false },
		{ patch: { organizationId: "other-org" }, allowed: false },
	])(
		"uses the OS approver's live connection permission: %j",
		async ({ patch, allowed }) => {
			const row = approval({
				resolvedBy: "user:reviewer",
				payload: {
					...payload,
					requestingAgent: { principalId: "agent" },
					target: { transport: "mcp" },
				},
			});
			const outcome = await settleOwnerToolCallApproval(
				{
					...context,
					organizationId: "org-1",
					userRole: "owner",
					user: { sub: "reviewer" },
					headers: new Headers({ Cookie: "DS=approver-session" }),
					...patch,
				} as BaseContext,
				{ approval: row, status: "approved" },
			);
			expect(outcome).toBe(allowed ? "succeeded" : "failed");
			if (allowed) {
				expect(mocks.executor).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						verifiedConnectionExecute: true,
						verifiedConnectionAdmin: false,
						verifiedHumanBearerToken: "approver-session",
						payload: expect.objectContaining({
							initiatedByUserId: "reviewer",
							approvalRequesterUserId: "owner-1",
						}),
					}),
				);
			} else expect(mocks.executor).not.toHaveBeenCalled();
		},
	);
	it("runs the stored call once on approval and records the result on the request", async () => {
		expect(
			await settleOwnerToolCallApproval(context, {
				approval: approval(),
				status: "approved",
			}),
		).toBe("succeeded");
		expect(mocks.claim).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				id: "11111111-1111-4111-8111-111111111111",
				organizationId: "org-1",
			}),
		);
		expect(mocks.executor).toHaveBeenCalledTimes(1);
		expect(mocks.executor).toHaveBeenCalledWith(
			expect.objectContaining({
				approvalRequestId: "11111111-1111-4111-8111-111111111111",
				payload: {
					appSlug: "example-unified",
					toolId: payload.toolId,
					target: payload.target,
					args: payload.args,
					organizationId: "org-1",
					initiatedByUserId: "owner-1",
				},
			}),
		);
		expect(mocks.record).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				execution: expect.objectContaining({
					status: "executed",
					summary: "Delete descope aih mcp client",
				}),
			}),
		);
		expect(mocks.receipt).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				outcome: "succeeded",
				idempotencyKey: "owner-tool-call:11111111-1111-4111-8111-111111111111",
			}),
		);
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "approval.executed",
				actorId: "owner-1",
			}),
		);
	});
	it("reaches the stored call through the shared Home settle point", async () => {
		expect(
			await settleHomeToolWriteApproval(context, {
				approval: approval(),
				status: "approved",
			}),
		).toBe("succeeded");
		expect(mocks.executor).toHaveBeenCalledTimes(1);
	});
	it("runs once when approved twice or settled again", async () => {
		const row = approval();
		await settleOwnerToolCallApproval(context, {
			approval: row,
			status: "approved",
		});
		mocks.claim.mockResolvedValue(false);
		expect(
			await settleOwnerToolCallApproval(context, {
				approval: row,
				status: "approved",
			}),
		).toBe("unknown");
		expect(
			await settleOwnerToolCallApproval(context, {
				approval: approval({
					payload: {
						...payload,
						execution: { status: "executed", startedAt: "x" },
					},
				}),
				status: "approved",
			}),
		).toBe("succeeded");
		expect(mocks.executor).toHaveBeenCalledTimes(1);
	});
	it.each(["rejected", "cancelled"] as const)(
		"never runs a %s decision",
		async (status) => {
			expect(
				await settleOwnerToolCallApproval(context, {
					approval: approval({ status }),
					status,
				}),
			).toBe("not_applicable");
			expect(mocks.claim).not.toHaveBeenCalled();
			expect(mocks.executor).not.toHaveBeenCalled();
		},
	);
	it("never runs an expired request (the claim refuses it)", async () => {
		mocks.claim.mockResolvedValue(false);
		expect(
			await settleOwnerToolCallApproval(context, {
				approval: approval({ expiresAt: "2026-10-28T19:01:00.000Z" }),
				status: "approved",
			}),
		).toBe("unknown");
		expect(mocks.executor).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it("records a failure when the target changed at apply time", async () => {
		mocks.executor.mockResolvedValue({
			ok: false,
			error:
				'Tool "example_unified_tedix__delete_descope_aih_mcp_client" is no longer available on example-unified',
		});
		expect(
			await settleOwnerToolCallApproval(context, {
				approval: approval(),
				status: "approved",
			}),
		).toBe("failed");
		expect(mocks.record).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				execution: expect.objectContaining({
					status: "failed",
					error: expect.stringContaining("no longer available"),
				}),
			}),
		);
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ action: "approval.execution_failed" }),
		);
	});
	it.each([
		["requester", [{ role: "member", status: "active" }]],
		[
			"approver",
			[
				{ role: "owner", status: "active" },
				{ role: "owner", status: "suspended" },
			],
		],
	])(
		"refuses to run when the %s lost authority at apply time",
		async (who, members) => {
			for (const member of members) mocks.member.mockResolvedValueOnce(member);
			expect(
				await settleOwnerToolCallApproval(context, {
					approval: approval(),
					status: "approved",
				}),
			).toBe("failed");
			expect(mocks.executor).not.toHaveBeenCalled();
			expect(mocks.record).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					execution: expect.objectContaining({
						status: "failed",
						error: expect.stringContaining(who),
					}),
				}),
			);
		},
	);
	it("ignores policy rows and other payload kinds", async () => {
		expect(
			parseOwnerToolCallPayload({
				kind: "mcp_tool_call",
				appSlug: "tedix-unified",
				toolId: "tedix__add_comment",
				platformOperation: "work_items",
				initiatedByUserId: "owner-1",
			}),
		).toBeNull();
		expect(
			await settleOwnerToolCallApproval(context, {
				approval: approval({
					actionType: "home.tool_write",
					payload: { kind: "home_tool_write" },
				}),
				status: "approved",
			}),
		).toBe("not_applicable");
	});
	it("replays a connect request on the organization gateway and others where they ran", () => {
		expect(
			ownerToolReplayAppSlug({
				appSlug: "connect",
				organizationId: "org-1",
				organizationSlug: "example",
			}),
		).toBe("example-unified");
		expect(
			ownerToolReplayAppSlug({
				appSlug: "mail",
				organizationId: "org-1",
				organizationSlug: "example",
			}),
		).toBe("mail");
	});
	it("finds the mounted tool by its source-qualified name", () => {
		const tools = [
			{ name: "tedix__delete_descope_aih_mcp_client" },
			{ name: "mail__send" },
			{ name: "send" },
		];
		expect(
			resolveReplayTool(
				tools,
				"example_unified_tedix__delete_descope_aih_mcp_client",
			)?.name,
		).toBe("tedix__delete_descope_aih_mcp_client");
		expect(resolveReplayTool(tools, "mail__send")?.name).toBe("mail__send");
		expect(resolveReplayTool(tools, "other_mail__delete")).toBeUndefined();
		// A bare suffix is not a mount: "send" must not stand in for "mail__send".
		expect(resolveReplayTool(tools, "example_unified__send")).toBeUndefined();
	});
	it("records a platform-side failure as retryable and a refusal as final", async () => {
		mocks.executor.mockResolvedValueOnce({
			ok: false,
			error: 'Tool "x" is no longer available on example-unified',
			retryable: true,
		});
		await settleOwnerToolCallApproval(context, {
			approval: approval(),
			status: "approved",
		});
		expect(mocks.record).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				execution: expect.objectContaining({
					status: "failed",
					retryable: true,
				}),
			}),
		);
		mocks.executor.mockResolvedValueOnce({
			ok: false,
			error: "insufficient_scope: platform:admin",
		});
		await settleOwnerToolCallApproval(context, {
			approval: approval(),
			status: "approved",
		});
		expect(mocks.record).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				execution: expect.objectContaining({
					status: "failed",
					retryable: false,
				}),
			}),
		);
	});
	it("records an ambiguous consumed transport failure as non-retryable", async () => {
		mocks.executor.mockResolvedValueOnce({
			ok: false,
			error: "transport failed",
			retryable: true,
		});
		mocks.record.mockImplementationOnce(async (_db, input) => ({
			...input.execution,
			retryable: false,
		}));
		await settleOwnerToolCallApproval(context, {
			approval: approval(),
			status: "approved",
		});
		expect(mocks.receipt).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				observedError: expect.objectContaining({ retryable: false }),
			}),
		);
	});
});

describe("owner tool approval retry", () => {
	/** The retry's outcome, awaiting the claimed run the way the procedure does without `waitUntil`. */
	const retry = async (
		input: Parameters<typeof retryOwnerToolCallExecution>[1],
	) => {
		const outcome = await retryOwnerToolCallExecution(context, input);
		return typeof outcome === "string" ? outcome : outcome.run;
	};
	it("treats a run cut off before the gateway consumed the approval as failed", async () => {
		const stale = new Date(Date.now() - 11 * 60 * 1000).toISOString();
		expect(
			await retry({
				approval: failed({
					status: "running",
					startedAt: stale,
					attempt: 2,
					retriedBy: "admin-1",
				}),
				retriedBy: "admin-2",
			}),
		).toBe("succeeded");
		expect(mocks.reclaim).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ staleBefore: expect.any(String) }),
		);
		expect(
			await retry({
				approval: failed({
					status: "running",
					startedAt: new Date().toISOString(),
				}),
				retriedBy: "admin-2",
			}),
		).toBe("still_running");
		expect(mocks.executor).toHaveBeenCalledTimes(1);
	});
	const failed = (
		execution: Record<string, unknown> = {
			status: "failed",
			startedAt: "2026-10-28T13:23:45.692Z",
			finishedAt: "2026-10-28T13:23:46.311Z",
			error:
				'Tool "example_unified_tedix__delete_descope_aih_mcp_client" is no longer available on example-unified',
		},
	) => approval({ payload: { ...payload, execution } });

	it("runs the stored call once more and records the second attempt", async () => {
		expect(
			await retry({
				approval: failed(),
				retriedBy: "admin-2",
			}),
		).toBe("succeeded");
		expect(mocks.reclaim).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				id: "11111111-1111-4111-8111-111111111111",
				organizationId: "org-1",
				retriedBy: "admin-2",
			}),
		);
		expect(mocks.executor).toHaveBeenCalledTimes(1);
		expect(mocks.executor).toHaveBeenCalledWith(
			expect.objectContaining({
				approvalRequestId: "11111111-1111-4111-8111-111111111111",
				payload: expect.objectContaining({
					appSlug: "example-unified",
					toolId: payload.toolId,
					args: payload.args,
				}),
			}),
		);
		expect(mocks.record).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				execution: expect.objectContaining({
					status: "executed",
					attempt: 2,
					retriedBy: "admin-2",
				}),
			}),
		);
		expect(mocks.receipt).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				idempotencyKey:
					"owner-tool-call:11111111-1111-4111-8111-111111111111:retry",
			}),
		);
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "approval.executed",
				metadata: expect.objectContaining({ attempt: 2, retriedBy: "admin-2" }),
			}),
		);
	});
	it("re-checks requester and approver authority before the retry", async () => {
		mocks.member.mockResolvedValueOnce({ role: "member", status: "active" });
		expect(
			await retry({
				approval: failed(),
				retriedBy: "admin-2",
			}),
		).toBe("failed");
		expect(mocks.executor).not.toHaveBeenCalled();
	});
	it("counts a further retry of a platform-side failure, and refuses a refusal by the target and a run that did not fail", async () => {
		expect(
			await retry({
				approval: failed({
					status: "failed",
					startedAt: "x",
					error: "Provider tool call failed (transport)",
					attempt: 2,
					retriedBy: "admin-2",
				}),
				retriedBy: "admin-2",
			}),
		).toBe("succeeded");
		expect(mocks.reclaim).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({ attempt: 3 }),
		);
		mocks.reclaim.mockClear();
		mocks.executor.mockClear();
		expect(
			await retry({
				approval: failed({
					status: "failed",
					startedAt: "x",
					error: "insufficient_scope: platform:admin",
					retryable: false,
				}),
				retriedBy: "admin-2",
			}),
		).toBe("not_retryable");
		expect(
			await retry({
				approval: failed({ status: "executed", startedAt: "x" }),
				retriedBy: "admin-2",
			}),
		).toBe("not_failed");
		expect(
			await retry({
				approval: approval({ status: "expired" }),
				retriedBy: "admin-2",
			}),
		).toBe("not_owner_tool_call");
		expect(mocks.reclaim).not.toHaveBeenCalled();
		expect(mocks.executor).not.toHaveBeenCalled();
	});
	it("never runs when the retry claim is lost", async () => {
		mocks.reclaim.mockResolvedValue(false);
		expect(
			await retry({
				approval: failed(),
				retriedBy: "admin-2",
			}),
		).toBe("claim_lost");
		expect(mocks.executor).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
	});
});

it.each([true, false])(
	"keeps provider result echoes out of shared audit metadata (success=%s)",
	async (ok) => {
		mocks.executor.mockResolvedValue(
			ok
				? {
						ok: true,
						data: {
							message: "private-result-marker",
							token: "private-result-marker",
						},
					}
				: { ok: false, error: "private-result-marker", retryable: true },
		);
		await settleOwnerToolCallApproval(context, {
			approval: approval(),
			status: "approved",
		});
		expect(mocks.audit).toHaveBeenCalledOnce();
		expect(JSON.stringify(mocks.audit.mock.calls[0]?.[1])).not.toContain(
			"private-result-marker",
		);
		expect(mocks.audit.mock.calls[0]?.[1]).toMatchObject({
			resourceId: approval().id,
			metadata: { toolId: payload.toolId },
		});
		// Private receipt data remains available through the requester-bound read.
		expect(JSON.stringify(mocks.receipt.mock.calls[0]?.[1])).toContain(
			"private-result-marker",
		);
	},
);

describe("continuing an approved purge", () => {
	const purgeArgs = {
		kinds: ["conversations", "outputs", "workspaces"],
		dryRun: false,
	};
	const purgePayload = {
		...payload,
		toolId: "example_unified_tedix__purge_archived_os_items",
		target: {
			transport: "rpc",
			endpoint: "osWorkspaces/workspaces/purgeArchived",
			mcpToolName: null,
			providerId: null,
			configHash: "abc",
		},
		args: purgeArgs,
	};
	const kind = (over: Record<string, unknown> = {}) => ({
		examined: 10,
		eligible: 8,
		deleted: 8,
		skipped: 2,
		skippedByReason: { pinned: 2 },
		sampleIds: [],
		sampleSkipped: [],
		remaining: 0,
		...over,
	});
	const unfinished = {
		purgeId: "purge-1",
		dryRun: false,
		complete: false,
		stoppedBy: "work_budget",
		conversations: kind(),
		outputs: kind({ remaining: 5, nextAfterId: "out-9" }),
		workspaces: kind({ examined: 0, deleted: 0, skipped: 0, remaining: 7 }),
	};
	const step = (data: unknown, over: Record<string, unknown> = {}) =>
		nextOwnerToolContinuation({
			args: purgeArgs,
			prior: null,
			data,
			approvalExpiresAt: "2099-01-01T00:00:00.000Z",
			now: Date.parse("2026-11-11T00:00:00.000Z"),
			...over,
		});

	it("narrows the next run to the kinds left, resuming after the last item examined", () => {
		const { state, step: next } = step(unfinished);
		expect(next).toEqual({
			kind: "continue",
			args: {
				kinds: ["outputs", "workspaces"],
				dryRun: false,
				resumeAfter: { outputs: "out-9" },
			},
		});
		expect(state).toMatchObject({
			runs: 1,
			approvedArgs: purgeArgs,
			purgeIds: ["purge-1"],
			totals: {
				conversations: { deleted: 8, skipped: 2 },
				outputs: { deleted: 8, skipped: 2 },
				workspaces: { deleted: 0, skipped: 0 },
			},
		});
	});

	it("stops when complete, when nothing could be checked, at the run limit and at expiry", () => {
		expect(
			step({
				...unfinished,
				complete: true,
				outputs: kind(),
				workspaces: kind(),
			}).step,
		).toEqual({ kind: "done", reason: null });
		expect(
			step({
				...unfinished,
				conversations: kind({ examined: 0, remaining: 3 }),
				outputs: kind({ examined: 0, remaining: 5 }),
				workspaces: kind({ examined: 0, remaining: 7 }),
			}).step,
		).toMatchObject({
			kind: "done",
			reason: expect.stringContaining("could not check"),
		});
		expect(
			step(unfinished, {
				prior: {
					runs: MAX_OWNER_TOOL_CONTINUATION_RUNS - 1,
					approvedArgs: purgeArgs,
					totals: {},
					purgeIds: [],
				},
			}).step,
		).toMatchObject({ kind: "done", reason: expect.stringContaining("runs") });
		expect(
			step(unfinished, { approvalExpiresAt: "2026-11-10T00:00:00.000Z" }).step,
		).toMatchObject({
			kind: "done",
			reason: expect.stringContaining("expired"),
		});
	});

	it("keeps going after a run the busy database stopped before any item", () => {
		expect(
			step({
				...unfinished,
				stoppedBy: "database_busy",
				conversations: kind({ examined: 0, remaining: 3 }),
				outputs: kind({ examined: 0, remaining: 5 }),
				workspaces: kind({ examined: 0, remaining: 7 }),
			}).step,
		).toMatchObject({ kind: "continue" });
	});

	it("queues an approved purge for the approval queue instead of running it in the request", async () => {
		expect(
			await settleOwnerToolCallApproval(context, {
				approval: approval({ payload: purgePayload }),
				status: "approved",
			}),
		).toBe("queued");
		expect(mocks.queue).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ id: "11111111-1111-4111-8111-111111111111" }),
		);
		expect(mocks.claim).not.toHaveBeenCalled();
		expect(mocks.executor).not.toHaveBeenCalled();
	});

	it("re-queues purge runs that were cut off, every tick", async () => {
		await runQueuedOwnerToolApprovals(context);
		expect(mocks.requeueStale).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				endpoints: ["osWorkspaces/workspaces/purgeArchived"],
			}),
		);
	});

	it("re-arms the approval with the narrowed call instead of finishing", async () => {
		mocks.executor.mockResolvedValue({ ok: true, data: unfinished });
		mocks.listDue.mockResolvedValueOnce([
			approval({
				payload: {
					...purgePayload,
					execution: {
						status: "queued",
						startedAt: "2026-11-11T00:00:00.000Z",
					},
				},
			}),
		]);
		expect(await runQueuedOwnerToolApprovals(context)).toBe(1);
		expect(mocks.continueRun).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				id: "11111111-1111-4111-8111-111111111111",
				args: {
					kinds: ["outputs", "workspaces"],
					dryRun: false,
					resumeAfter: { outputs: "out-9" },
				},
				execution: expect.objectContaining({
					status: "queued",
					summary: expect.stringMatching(
						/^Deleted 8 conversations.*continuing$/,
					),
				}),
				continuation: expect.objectContaining({ runs: 1 }),
			}),
		);
		expect(mocks.record).not.toHaveBeenCalled();
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "approval.executed",
				metadata: expect.objectContaining({
					run: 1,
					continued: true,
					purgeId: "purge-1",
				}),
			}),
		);
	});

	it("records the whole run's totals when the last run finishes", async () => {
		mocks.executor.mockResolvedValue({
			ok: true,
			data: {
				...unfinished,
				purgeId: "purge-2",
				complete: true,
				stoppedBy: "finished",
				conversations: undefined,
				outputs: kind({ deleted: 5, skipped: 0 }),
				workspaces: kind({ deleted: 7, skipped: 0 }),
			},
		});
		const narrowed = {
			...purgePayload,
			args: {
				kinds: ["outputs", "workspaces"],
				dryRun: false,
				resumeAfter: { outputs: "out-9" },
			},
			execution: { status: "queued", startedAt: "2026-11-11T00:00:00.000Z" },
			continuation: {
				runs: 1,
				approvedArgs: purgeArgs,
				totals: {
					conversations: { deleted: 8, skipped: 2 },
					outputs: { deleted: 8, skipped: 2 },
				},
				purgeIds: ["purge-1"],
			},
		};
		mocks.listDue.mockResolvedValueOnce([approval({ payload: narrowed })]);
		expect(await runQueuedOwnerToolApprovals(context)).toBe(1);
		// The next step of the approved call, not an owner's retry.
		expect(mocks.reclaim).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				retriedBy: "approval-continuation",
				attempt: 1,
			}),
		);
		expect(mocks.executor).toHaveBeenCalledWith(
			expect.objectContaining({
				payload: expect.objectContaining({ args: narrowed.args }),
			}),
		);
		expect(mocks.continueRun).not.toHaveBeenCalled();
		expect(mocks.record).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				execution: expect.objectContaining({
					status: "executed",
					summary:
						"Deleted 8 conversations (2 skipped), 13 outputs (2 skipped), 7 workspaces over 2 runs",
				}),
			}),
		);
		expect(mocks.receipt).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				idempotencyKey:
					"owner-tool-call:11111111-1111-4111-8111-111111111111:run-2",
			}),
		);
	});

	it("keeps running continuing calls in the same tick until the time budget", async () => {
		mocks.executor.mockResolvedValue({ ok: true, data: unfinished });
		const continuing = approval({
			payload: {
				...purgePayload,
				execution: { status: "queued", startedAt: "2026-11-11T00:00:00.000Z" },
				continuation: {
					runs: 1,
					approvedArgs: purgeArgs,
					totals: {},
					purgeIds: [],
				},
			},
		});
		mocks.listDue.mockResolvedValue([continuing]);
		let clock = 0;
		expect(
			await runQueuedOwnerToolApprovals(context, {
				budgetMs: 25,
				now: () => (clock += 10),
			}),
		).toBe(2);
	});

	it("never continues another tool, a dry run or a failed run", async () => {
		mocks.executor.mockResolvedValue({ ok: true, data: unfinished });
		await settleOwnerToolCallApproval(context, {
			approval: approval(),
			status: "approved",
		});
		await settleOwnerToolCallApproval(context, {
			approval: approval({
				payload: { ...purgePayload, args: { ...purgeArgs, dryRun: true } },
			}),
			status: "approved",
		});
		mocks.executor.mockResolvedValue({ ok: false, error: "boom" });
		mocks.listDue.mockResolvedValueOnce([
			approval({
				payload: {
					...purgePayload,
					execution: {
						status: "queued",
						startedAt: "2026-11-11T00:00:00.000Z",
					},
				},
			}),
		]);
		await runQueuedOwnerToolApprovals(context);
		expect(mocks.continueRun).not.toHaveBeenCalled();
		expect(mocks.record).toHaveBeenCalledTimes(3);
	});
});

it.each([true, false])(
	"tells the linked Work how the approved exact call ended: %s",
	async (ok) => {
		const workItemId = "33333333-3333-4333-8333-333333333333";
		const row = approval({
			payload: {
				...payload,
				workItemId,
				toolId: "archive_project",
				target: { transport: "rpc", endpoint: "projects/archive" },
				args: { id: "project-1" },
			},
		});
		mocks.executor.mockResolvedValue(
			ok
				? { ok: true, data: { id: "project-1", status: "archived" } }
				: { ok: false, error: "Project changed" },
		);
		const waitUntil = vi.fn();
		const result = await settleOwnerToolCallApproval(
			{ ...context, waitUntil } as BaseContext,
			{ approval: row, status: "approved" },
		);
		expect(result).toBe(ok ? "succeeded" : "failed");
		// A caller that disconnects mid-run must not cut the claimed run off.
		expect(waitUntil).toHaveBeenCalledOnce();
		const notRun = `The approved call archive_project did not run: Project changed (approval ${row.id})`;
		expect(mocks.continueWork).toHaveBeenCalledWith(expect.anything(), {
			orgId: row.orgId,
			workItemId,
			kind: "approval",
			requestId: row.id,
			responseId: row.id,
			at: expect.any(String),
			...(ok ? {} : { body: notRun }),
		});
		if (ok) expect(mocks.comment).not.toHaveBeenCalled();
		else
			expect(mocks.comment).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ workItemId, body: notRun }),
			);
	},
);
