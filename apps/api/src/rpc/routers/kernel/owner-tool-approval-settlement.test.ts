import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { call } from "@orpc/server";
import { canonicalDigest } from "../../../lib/blueprint-digest";
import type { BaseContext } from "../../orpc";
import type { tediApprovalRequests } from "@tedix/db/schema/approvals";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { PLATFORM_APPROVAL_TRANSPORT } from "@tedix/api-contract/schemas/work-platform-approval";
import { workApprovalScopeDigest } from "../owner-tool-call-identity";
import { resolveApprovalPrincipal } from "../tedi-approval-decision";
import {
	executeWorkGmailDraftApproval,
	requestWorkGmailDraftProcedure,
} from "../work-items/gmail-draft-approval";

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
	attempt: vi.fn(),
	readApproval: vi.fn(),
	createApproval: vi.fn(),
	token: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", async (load) => ({
	...(await load<object>()),
	getWorkItemById: mocks.work,
}));
vi.mock("@tedix/db/queries/work-items/attempt-reads", async (load) => ({
	...(await load<object>()),
	getRecordedWorkItemAttempt: mocks.attempt,
}));
vi.mock("@tedix/db/queries/tedi-reads", async (load) => ({
	...(await load<object>()),
	getTediById: vi.fn(async () => ({
		organizationId: "org-1",
		retiredAt: null,
	})),
}));
vi.mock("@tedix/db/queries/approval-reads", async (load) => ({
	...(await load<object>()),
	getApprovalRequestById: mocks.readApproval,
}));
vi.mock("@tedix/db/queries/approvals/create", async (load) => ({
	...(await load<object>()),
	createApprovalRequestWithAudit: mocks.createApproval,
}));
vi.mock("@tedix/db/queries/connection-instances", async (load) => ({
	...(await load<object>()),
	getConnectionInstance: vi.fn(async (_db, _owner, id) => ({
		id,
		tokenSub: "test-mailbox",
		tokenIds: ["pinned-grant"],
	})),
}));
vi.mock("@tedix/db/queries/connection-providers", async (load) => ({
	...(await load<object>()),
	getConnectionProviderByDescopeAppId: vi.fn(async () => ({
		id: "google-gmail",
	})),
}));
vi.mock("@tedix/auth/named-connection-tokens", async (load) => ({
	...(await load<object>()),
	fetchNamedTenantConnectionToken: mocks.token,
}));
vi.mock("@tedix/db/queries/work-items/factory-state", async (load) => ({
	...(await load<object>()),
	getScopedWorkItem: mocks.work,
}));
vi.mock("../../../services/tool-schema-sync", () => ({
	runToolSchemaSync: mocks.previewSync,
}));
vi.mock("@tedix/db/queries/work-items/comments", () => ({
	addWorkItemComment: mocks.comment,
}));
vi.mock("@tedix/db/queries/work-items/decision-continuation", () => ({
	recordWorkDecisionContinuation: mocks.continueWork,
}));
vi.mock("@tedix/db/queries/owner-tool-approvals/consumption", async (load) => ({
	...(await load<object>()),
	consumeOwnerToolApproval: mocks.consume,
}));
vi.mock("@tedix/db/queries/owner-tool-approvals/execution", async (load) => ({
	...(await load<object>()),
	claimOwnerToolApprovalExecution: mocks.claim,
	reclaimOwnerToolApprovalExecution: mocks.reclaim,
	continueOwnerToolApprovalExecution: mocks.continueRun,
	queueOwnerToolApprovalExecution: mocks.queue,
	recordOwnerToolApprovalExecution: mocks.record,
}));
vi.mock("@tedix/db/queries/owner-tool-approvals/sweeps", async (load) => ({
	...(await load<object>()),
	requeueStaleContinuableOwnerToolApprovals: mocks.requeueStale,
	failConsumedStaleOwnerToolRuns: mocks.failConsumedStale,
	listDueOwnerToolApprovals: mocks.listDue,
}));
vi.mock("@tedix/db/queries/approval-simulations", async (load) => ({
	...(await load<object>()),
	recordApprovalExecutionReceipt: mocks.receipt,
}));
vi.mock("@tedix/db/queries/audit/write", async (load) => ({
	...(await load<object>()),
	insertAuditEvent: mocks.audit,
}));
vi.mock("@tedix/db/queries/member-reads", async (load) => ({
	...(await load<object>()),
	getMemberByUserId: mocks.member,
}));
vi.mock("@tedix/db/queries/organizations/records", async (load) => ({
	...(await load<object>()),
	getOrganizationById: mocks.organization,
}));
import {
	MAX_OWNER_TOOL_CONTINUATION_RUNS,
	nextOwnerToolContinuation,
} from "./owner-tool-continuations";
import { setOwnerToolExecutorForTest } from "./owner-tool-run";
import {
	retryOwnerToolCallExecution,
	runQueuedOwnerToolApprovals,
	settleOwnerToolCallApproval,
} from "./owner-tool-settle";
import { settleHomeToolWriteApproval } from "./write-approval-settlement";
import { resolveReplayTool } from "./write-executor-replay";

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
afterEach(() => {
	setOwnerToolExecutorForTest(null);
	vi.unstubAllGlobals();
});

describe("owner tool approval settlement", () => {
	it("requires the admitted tedi, independent approval, exact content and mailbox, and consumes a draft call once", async () => {
		const work = {
			id: "4171348c-7a2a-4bbb-a2b4-3540c322cbf2",
			orgId: "org-1",
			disposition: "accepted",
			version: 3,
			title: "Test one unsent draft",
			accountableOwnerType: "user",
			accountableOwnerId: "owner-1",
		};
		const tediId = "tedi-1";
		const attemptId = "6d70b640-de5d-4384-b56a-1f9c4b1405aa";
		const content = { subject: "Draft test", body: "Synthetic test body." };
		const input = { id: work.id, attemptId, content };
		const owner = { ...context, organizationId: work.orgId };
		const tedi: BaseContext = {
			...owner,
			user: undefined,
			authType: "service-binding",
			serviceBindingPrincipal: "mcp-edge",
			tediId,
			headers: new Headers({ "X-Service-Binding": "true" }),
			tediScopes: ["mcp:work.write"],
		};
		mocks.work.mockResolvedValue(work);
		mocks.member.mockResolvedValue({
			userId: "owner-1",
			role: "owner",
			status: "active",
			kind: "human",
		});
		mocks.organization.mockResolvedValue({
			slug: "example",
			descopeTenantId: "fixture-tenant",
			metadata: {
				workGmailDraft: {
					workItemId: work.id,
					tediId,
					providerAppId: "fixture-gmail",
					connectionInstanceId: "fa5205c0-dde7-42aa-9a7b-5c7ed10380d3",
					contentDigest: await canonicalDigest(content),
				},
			},
		});
		const attempt = {
			id: attemptId,
			executorType: "tedi",
			executorId: tediId,
			runtimeState: "running",
			expiresAt: "2099-01-01T00:00:00.000Z",
			admissionId: "fixture-admission",
		};
		mocks.attempt
			.mockResolvedValueOnce({ ...attempt, executorId: "other-tedi" })
			.mockResolvedValue(attempt);
		const token = {
			id: "pinned-grant",
			accessToken: "fixture-token",
			tokenSub: "test-mailbox",
		};
		mocks.token
			.mockResolvedValueOnce({ ...token, scopes: [] })
			.mockResolvedValue({
				...token,
				scopes: ["https://www.googleapis.com/auth/gmail.compose"],
			});
		let mailbox = "test@example.test";
		const gmail = vi.fn(async (url: string, init: RequestInit) => {
			const path = new URL(url).pathname;
			if (path.endsWith("/profile"))
				return Response.json({ emailAddress: mailbox });
			if (path.endsWith("/drafts") && init.method === "POST")
				return Response.json({ id: "draft-test" });
			if (path.endsWith("/drafts/draft-test") && init.method === "GET")
				return Response.json({
					id: "draft-test",
					message: { labelIds: ["DRAFT"] },
				});
			throw new Error("Unexpected Gmail operation");
		});
		vi.stubGlobal("fetch", gmail);
		let pending: ApprovalRow | undefined;
		mocks.createApproval.mockImplementation(async (_db, data) => {
			pending = approval({
				...data,
				status: "pending",
				resolvedAt: null,
				resolvedBy: null,
			});
			return pending;
		});
		mocks.readApproval.mockImplementation(async () => pending);

		const request = () =>
			call(requestWorkGmailDraftProcedure, input, { context: tedi });
		await expect(request()).rejects.toThrow("live admitted Work Attempt");
		await expect(request()).rejects.toThrow("compose consent");
		expect(gmail).not.toHaveBeenCalled();
		const receipt = await request();
		expect(receipt).toMatchObject({
			approvalRequestId: pending!.id,
			status: "pending",
			sent: false,
			broadGrantAdded: false,
		});
		expect(await request()).toEqual(receipt);
		expect(mocks.createApproval).toHaveBeenCalledTimes(1);
		expect(() => resolveApprovalPrincipal(tedi, pending!)).toThrow(
			"designated signed-in human",
		);
		await expect(
			executeWorkGmailDraftApproval(owner, pending!),
		).rejects.toThrow("changed");

		const approved = {
			...pending!,
			status: "approved" as const,
			resolvedBy: "user:owner-1",
		};
		const altered = {
			...approved,
			payload: {
				...approved.payload,
				args: { ...content, body: "Different body" },
			},
		};
		await expect(executeWorkGmailDraftApproval(owner, altered)).rejects.toThrow(
			"changed",
		);
		mailbox = "changed@example.test";
		await expect(
			executeWorkGmailDraftApproval(owner, approved),
		).rejects.toThrow("changed");
		expect(mocks.consume).not.toHaveBeenCalled();
		expect(gmail.mock.calls.every(([, init]) => init.method === "GET")).toBe(
			true,
		);

		mailbox = "test@example.test";
		mocks.consume.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
		expect(
			await settleOwnerToolCallApproval(owner, {
				approval: approved,
				status: "approved",
			}),
		).toBe("succeeded");
		await expect(
			executeWorkGmailDraftApproval(owner, approved),
		).rejects.toThrow("already used");
		const posts = gmail.mock.calls.filter(([, init]) => init.method === "POST");
		expect(posts).toHaveLength(1);
		expect(
			Buffer.from(
				JSON.parse(String(posts[0]![1].body)).message.raw,
				"base64url",
			).toString(),
		).toMatch(/^To: test@example\.test\r\n/);
		expect(mocks.executor).not.toHaveBeenCalled();
		expect(mocks.receipt).toHaveBeenCalledWith(
			context.db,
			expect.objectContaining({
				observedResult: expect.objectContaining({
					result: {
						draftId: "draft-test",
						sent: false,
						broadGrantAdded: false,
					},
				}),
			}),
		);
	});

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
				CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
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
		{ by: "requester", sub: "owner-1", scopes: [] },
		{ by: "requester", sub: "other-owner", scopes: ["connections.execute"] },
		{ by: "requester", sub: "owner-1", scopes: ["connections.read"] },
		{
			by: "requester",
			sub: "owner-1",
			scopes: ["connections.execute"],
			allowed: true,
		},
		{
			by: "requester",
			sub: "owner-1",
			scopes: ["connections.execute", "connections.admin"],
			allowed: true,
			admin: true,
		},
		{ by: "approver", sub: "reviewer", scopes: [] },
		{ by: "approver", sub: "owner-1", scopes: ["connections.execute"] },
		{
			by: "approver",
			sub: "reviewer",
			scopes: ["connections.execute"],
			allowed: true,
		},
		{
			by: "approver",
			sub: "reviewer",
			scopes: ["connections.execute"],
			authType: "service-binding",
		},
		{
			by: "approver",
			sub: "reviewer",
			scopes: ["connections.execute"],
			authType: "external_agent",
		},
	])(
		"runs an MCP approval only under the $by's verified connection grant: $sub $scopes $authType",
		async ({
			by,
			sub,
			scopes,
			authType = "user",
			allowed = false,
			admin = false,
		}) => {
			// An agent's request runs under the approving human, an owner's under their own grant.
			const agent = by === "approver";
			const row = approval({
				...(agent && { resolvedBy: "user:reviewer" }),
				payload: {
					...payload,
					...(agent && {
						requestingAgent: { principalId: "agent" },
						requestingAttemptId: "attempt-1",
						approverUserId: "reviewer",
					}),
					target: {
						transport: "mcp",
						providerId: "notion",
						mcpToolName: "notion-update-page",
					},
				},
			});
			const result = await settleOwnerToolCallApproval(
				{ ...context, authType, user: { sub, scopes } } as BaseContext,
				{ approval: row, status: "approved" },
			);
			expect(result).toBe(allowed ? "succeeded" : "failed");
			if (allowed)
				expect(mocks.executor).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						verifiedConnectionExecute: true,
						verifiedConnectionAdmin: admin,
						...(agent && {
							verifiedHumanBearerToken: "approving-human.jwt.token",
							payload: expect.objectContaining({
								initiatedByUserId: "reviewer",
								approvalRequesterUserId: "owner-1",
								args: payload.args,
							}),
						}),
					}),
				);
			else {
				expect(mocks.executor).not.toHaveBeenCalled();
				expect(mocks.record).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({
						execution: expect.objectContaining({
							retryable: false,
							// Only the requester's own grant can send it again.
							...(agent
								? { error: expect.stringContaining("approving owner") }
								: { actionBy: "requester" }),
						}),
					}),
				);
			}
		},
	);
	it.each([
		{ transport: "rpc", scopes: [], outcome: "succeeded" },
		{
			transport: "mcp",
			scopes: ["connections.execute"],
			outcome: "succeeded",
		},
		{ transport: "mcp", scopes: [], outcome: "failed" },
	])(
		"runs a tedi's approved $transport call as the tedi, without the approver's token: $scopes",
		async ({ transport, scopes, outcome }) => {
			const row = approval({
				resolvedBy: "user:reviewer",
				payload: {
					...payload,
					requestingTedi: { tediId: "tedi-1", scopes: ["mcp:*"] },
					target: { ...payload.target, transport },
				},
			});
			expect(
				await settleOwnerToolCallApproval(
					{ ...context, user: { sub: "reviewer", scopes } } as BaseContext,
					{ approval: row, status: "approved" },
				),
			).toBe(outcome);
			if (outcome === "failed") {
				expect(mocks.executor).not.toHaveBeenCalled();
				return;
			}
			const [run] = mocks.executor.mock.calls[0]!;
			expect(run.payload.initiatedByUserId).toBe("owner-1");
			expect(run.verifiedConnectionExecute).toBe(false);
			expect(run.verifiedHumanBearerToken).toBeUndefined();
			expect(mocks.audit).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ actorType: "tedi", actorId: "tedi-1" }),
			);
		},
	);
	it("lets only a signed-in person decide a tedi's own call", () => {
		const request = {
			orgId: "org-1",
			tediId: "anchor",
			actionType: "mcp.tool_call",
			payload: { ...payload, requestingTedi: { tediId: "tedi-1" } },
		};
		const person = { ...context, organizationId: "org-1" } as BaseContext;
		expect(resolveApprovalPrincipal(person, request)).toBe("user:owner-1");
		for (const patch of [
			{ authType: "tedi", tediId: "tedi-1", user: undefined },
			{ authType: "tedi", tediId: "tedi-2", user: undefined },
			{ tediId: "tedi-1" },
			{ externalAgentPrincipalId: "agent" },
			{ ownerHostSessionId: "host" },
			{ organizationId: "org-2" },
		])
			expect(() =>
				resolveApprovalPrincipal(
					{ ...person, ...patch } as BaseContext,
					request,
				),
			).toThrow(/Only a signed-in/);
	});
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
		{ patch: {}, allowed: true },
		// A call raised under a person's own login runs on their own approval,
		// never on another owner's.
		{ patch: {}, raisedBy: "reviewer", allowed: true },
		{ patch: {}, raisedBy: "owner-1", allowed: false },
		{ patch: { userRole: "member" }, raisedBy: "reviewer", allowed: false },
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
		async ({ patch, raisedBy, allowed }) => {
			const row = approval({
				resolvedBy: "user:reviewer",
				payload: {
					...payload,
					...(raisedBy
						? { initiatedByUserId: raisedBy }
						: { requestingAgent: { principalId: "agent" } }),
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
							...(!raisedBy && { approvalRequesterUserId: "owner-1" }),
						}),
					}),
				);
			} else expect(mocks.executor).not.toHaveBeenCalled();
		},
	);
	it("runs the stored call through Home settlement once, even if settled again", async () => {
		const row = approval();
		const settle = (approval: ApprovalRow) =>
			settleHomeToolWriteApproval(context, { approval, status: "approved" });

		expect(await settle(row)).toBe("succeeded");
		mocks.claim.mockResolvedValue(false);
		expect(await settle(row)).toBe("unknown");
		expect(
			await settle(
				approval({
					payload: {
						...payload,
						execution: { status: "executed", startedAt: "x" },
					},
				}),
			),
		).toBe("succeeded");
		expect(mocks.executor).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				approvalRequestId: row.id,
				payload: {
					appSlug: "example-unified",
					toolId: payload.toolId,
					target: payload.target,
					args: payload.args,
					organizationId: row.orgId,
					initiatedByUserId: payload.initiatedByUserId,
				},
			}),
		);
		expect(mocks.record).toHaveBeenCalledExactlyOnceWith(
			context.db,
			expect.objectContaining({
				id: row.id,
				organizationId: row.orgId,
				execution: expect.objectContaining({ status: "executed" }),
			}),
		);
		expect(mocks.receipt).toHaveBeenCalledExactlyOnceWith(
			context.db,
			expect.objectContaining({
				outcome: "succeeded",
				idempotencyKey: `owner-tool-call:${row.id}`,
			}),
		);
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
	it.each([
		{
			resolvedBy: "policy",
			payload: {
				kind: "mcp_tool_call",
				appSlug: "tedix-unified",
				toolId: "tedix__add_comment",
				platformOperation: "work_items",
				initiatedByUserId: "owner-1",
			},
		},
		{ actionType: "home.tool_write", payload },
	])(
		"does not claim a policy receipt or another action type: %o",
		async (row) => {
			expect(
				await settleOwnerToolCallApproval(context, {
					approval: approval(row),
					status: "approved",
				}),
			).toBe("not_applicable");
			expect(mocks.claim).not.toHaveBeenCalled();
			expect(mocks.executor).not.toHaveBeenCalled();
		},
	);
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
	const failed = approval({
		payload: {
			...payload,
			execution: {
				status: "failed",
				startedAt: "2026-10-28T13:23:45.692Z",
				retryable: true,
			},
		},
	});
	const retry = async (approval = failed) => {
		const outcome = await retryOwnerToolCallExecution(context, {
			approval,
			retriedBy: "admin-2",
		});
		return typeof outcome === "string" ? outcome : outcome.run;
	};

	it("gives the retry receipt a key distinct from the original", async () => {
		expect(await retry()).toBe("succeeded");
		expect(mocks.receipt).toHaveBeenCalledWith(
			context.db,
			expect.objectContaining({
				idempotencyKey: `owner-tool-call:${failed.id}:retry`,
			}),
		);
	});
	it("does not retry after the requester loses authority", async () => {
		mocks.member.mockResolvedValueOnce({ role: "member", status: "active" });
		expect(await retry()).toBe("failed");
		expect(mocks.executor).not.toHaveBeenCalled();
	});
	it("does not retry an expired approval even if its execution is retryable", async () => {
		expect(await retry({ ...failed, status: "expired" })).toBe(
			"not_owner_tool_call",
		);
		expect(mocks.reclaim).not.toHaveBeenCalled();
		expect(mocks.executor).not.toHaveBeenCalled();
	});
	it("never runs when the retry claim is lost", async () => {
		mocks.reclaim.mockResolvedValue(false);
		expect(await retry()).toBe("claim_lost");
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
			action: ok ? "approval.executed" : "approval.execution_failed",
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
		deleted: 8,
		skipped: 2,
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
	const queued = approval({
		payload: {
			...purgePayload,
			execution: { status: "queued", startedAt: "2026-11-11T00:00:00.000Z" },
		},
	});

	it("stops when nothing could be checked, at the run limit and at expiry", () => {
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

	it("resumes with only the remaining purge arguments and records combined totals", async () => {
		mocks.listDue.mockResolvedValueOnce([queued]);
		mocks.executor
			.mockResolvedValueOnce({ ok: true, data: unfinished })
			.mockResolvedValueOnce({
				ok: true,
				data: {
					purgeId: "purge-2",
					dryRun: false,
					complete: true,
					stoppedBy: "finished",
					outputs: kind({ deleted: 5, skipped: 0 }),
					workspaces: kind({ deleted: 7, skipped: 0 }),
				},
			});
		mocks.continueRun.mockImplementationOnce(async (_db, next) => {
			const { args, execution, continuation } = next;
			mocks.listDue.mockResolvedValueOnce([
				approval({
					payload: { ...purgePayload, args, execution, continuation },
				}),
			]);
			return true;
		});

		expect(await runQueuedOwnerToolApprovals(context)).toBe(2);
		expect(mocks.requeueStale).toHaveBeenCalledWith(
			context.db,
			expect.objectContaining({ endpoints: [purgePayload.target.endpoint] }),
		);
		expect(mocks.continueRun).toHaveBeenCalledExactlyOnceWith(
			context.db,
			expect.objectContaining({
				id: queued.id,
				execution: expect.objectContaining({ status: "queued" }),
			}),
		);
		expect(mocks.executor).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				payload: expect.objectContaining({
					args: {
						kinds: ["outputs", "workspaces"],
						dryRun: false,
						resumeAfter: { outputs: "out-9" },
					},
				}),
			}),
		);
		expect(mocks.record).toHaveBeenCalledExactlyOnceWith(
			context.db,
			expect.objectContaining({
				execution: expect.objectContaining({
					status: "executed",
					summary:
						"Deleted 8 conversations (2 skipped), 13 outputs (2 skipped), 7 workspaces over 2 runs",
				}),
			}),
		);
		expect(mocks.receipt).toHaveBeenLastCalledWith(
			context.db,
			expect.objectContaining({
				idempotencyKey: `owner-tool-call:${queued.id}:run-2`,
			}),
		);
	});

	it("stops taking queued calls when the tick runs out of time", async () => {
		mocks.executor.mockResolvedValue({ ok: true, data: unfinished });
		mocks.listDue.mockResolvedValue([queued]);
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
		mocks.listDue.mockResolvedValueOnce([queued]);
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
				appSlug: "projects",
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
		expect(mocks.executor).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				payload: expect.objectContaining({ appSlug: "projects" }),
			}),
		);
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
