import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { call, ORPCError } from "@orpc/server";
import type { WorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { userContext } from "../rpc/test-context";

const mocks = vi.hoisted(() => ({
	surface: vi.fn(),
	account: vi.fn(),
	ownAccounts: vi.fn(),
	member: vi.fn(),
	organization: vi.fn(),
	create: vi.fn(),
	get: vi.fn(),
	consume: vi.fn(),
	pending: vi.fn(),
	anchor: vi.fn(),
	gateway: vi.fn(),
	provider: vi.fn(),
	ownToken: vi.fn(),
	receipt: vi.fn(),
	settle: vi.fn(),
	workspace: vi.fn(),
	resource: vi.fn(),
	outputQuery: vi.fn(),
	resolveApproval: vi.fn(),
	audit: vi.fn(),
	role: vi.fn(),
	runtimeRole: vi.fn(),
	membership: vi.fn(),
	findTool: vi.fn(),
	approvalTool: vi.fn(),
	tediProfile: vi.fn(),
}));
vi.mock("./workspace-document-owner", () => ({
	workspaceDocumentRuntime: () => ({ outputQuery: mocks.outputQuery }),
}));
vi.mock("@tedix/db/queries/audit", async (load) => ({
	...(await load<object>()),
	insertAuditEvent: mocks.audit,
}));
vi.mock("@tedix/db/queries/tedi-reads", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediByIdForOrganization: mocks.tediProfile,
}));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", async (load) => ({
	...(await load<object>()),
	getOsWorkspace: mocks.workspace,
}));
vi.mock("@tedix/db/queries/os-workspaces/resources", async (load) => ({
	...(await load<object>()),
	getOsWorkspaceResource: mocks.resource,
}));
vi.mock("@tedix/db/queries/os-workspace-access", async (load) => ({
	...(await load<object>()),
	readWorkspaceSessionRole: mocks.role,
	readWorkspaceRuntimeRole: mocks.runtimeRole,
}));
vi.mock("@tedix/db/queries/tools", async (load) => ({
	...(await load<object>()),
	findWorkspaceConnectionTool: mocks.findTool,
	getToolByIdForOrganization: mocks.approvalTool,
}));
vi.mock("@tedix/db/queries/connection-providers", async (load) => ({
	...(await load<object>()),
	getConnectionProviderByDescopeAppId: mocks.provider,
}));
vi.mock("@tedix/db/queries/os-workspaces/executions", async (load) => ({
	...(await load<object>()),
	createOsGadgetExecution: mocks.receipt,
	settleOsAppCallExecution: mocks.settle,
}));
vi.mock("../rpc/routers/connections/connection-candidates", () => ({
	fetchNamedConnection: mocks.ownToken,
}));
vi.mock("@tedix/db/queries/app-records", async (load) => ({
	...(await load<object>()),
	getAppByIdWithToolsForOrganization: mocks.surface,
}));
vi.mock("@tedix/db/queries/connection-instances", async (load) => ({
	...(await load<object>()),
	getConnectionInstance: mocks.account,
	listConnectionInstances: mocks.ownAccounts,
}));
vi.mock("@tedix/db/queries/member-reads", async (load) => ({
	...(await load<object>()),
	getMemberByUserId: mocks.member,
	getMemberAccessByUserId: mocks.membership,
}));
vi.mock("@tedix/db/queries/organizations", async (load) => ({
	...(await load<object>()),
	getOrganizationById: mocks.organization,
}));
vi.mock("@tedix/db/queries/approvals", async (load) => ({
	...(await load<object>()),
	createApprovalRequestWithAudit: mocks.create,
	resolveApprovalRequest: mocks.resolveApproval,
}));
vi.mock("@tedix/db/queries/approval-reads", async (load) => ({
	...(await load<object>()),
	getApprovalRequestById: mocks.get,
}));
vi.mock("@tedix/db/queries/owner-tool-approval-execution", async (load) => ({
	...(await load<object>()),
	consumeOwnerToolApproval: mocks.consume,
	findPendingOwnerToolApproval: mocks.pending,
	getApprovalAnchor: mocks.anchor,
}));
vi.mock("../lib/first-party-mcp", () => ({
	requestFirstPartyMcp: mocks.gateway,
}));
// Load the real governance router during test collection so the first case
// measures the adapter call without Vite's cold transform of the router graph.
import { requestOwnerToolApproval } from "../rpc/routers/mcp-governance-owner-approval";
import { callWorkspaceAppConnection } from "./os-app-connection";
import {
	decideLinkedWorkspaceAccountApproval,
	readLinkedWorkspaceAccount,
} from "./workspace-connection-read";

const resource = {
	id: "resource-1",
	organizationId: "org-1",
	workspaceId: "workspace-1",
	slot: "calendar",
	providerId: "fictional-calendar",
	connectionScope: "user",
	personalOwnerUserId: "user-1",
	connectionInstanceId: "account-1",
	resourceType: "calendar",
	providerResourceId: "calendar-1",
	requiredScopes: '["calendar.read"]',
	status: "active",
	updatedAt: "2026-01-01",
} as OsWorkspaceResourceRow;
const sharedSlot = {
	...resource,
	connectionScope: "tenant",
	personalOwnerUserId: null,
} satisfies OsWorkspaceResourceRow;
const session = {
	organizationId: "org-1",
	workspaceId: "workspace-1",
	gadgetId: "gadget-1",
	revisionId: "revision-1",
	role: "build",
	actorUserId: "user-1",
	principal: { kind: "user", id: "user-1" },
} as WorkspaceAppSession;
const input = {
	appId: "app-1",
	toolId: "list_events",
	arguments: { calendarId: "calendar-1" },
};
function context(sub = "user-1") {
	return userContext({
		sub,
		env: {
			ENVIRONMENT: "test",
			MCP_URL: "https://mcp.example.test",
			MCP_SERVICE: { fetch: vi.fn() },
		} as unknown as CloudflareEnv,
	});
}
function surface({
	slot = resource,
	toolId = input.toolId,
	path = "calendarId",
	scopes = ["calendar.read"],
} = {}) {
	return {
		app: {
			slug: "connection-reader",
			metadata: {
				mcpConfig: {
					connectionProviderId: slot.providerId,
					connectionInstanceId: slot.connectionInstanceId,
					connectionScope: slot.connectionScope,
				},
			},
		},
		tools: [
			{
				id: "tool-row-1",
				enabled: true,
				toolId,
				annotations: { readOnlyHint: true },
				config: {
					transport: "mcp",
					mcpToolName: toolId,
					connectionReadOnly: true,
					auth: { type: "connection", connectionId: slot.providerId, scopes },
					personalResourceBinding: {
						operation: "read",
						resourceType: slot.resourceType,
						paths: [[path]],
					},
				},
			},
		],
	};
}
const ownerAccount = {
	id: "account-1",
	tokenIds: ["grant-1"],
	tokenSub: "subject-1",
};
const ownAccount = {
	id: "account-2",
	providerId: resource.providerId,
	tokenIds: ["grant-2"],
	tokenSub: "subject-2",
};
const providerResult = "private provider data";
beforeEach(() => {
	vi.resetAllMocks();
	mocks.surface.mockResolvedValue(surface());
	mocks.account.mockResolvedValue(ownerAccount);
	mocks.ownAccounts.mockResolvedValue([]);
	mocks.member.mockResolvedValue({ status: "active", role: "owner" });
	mocks.role.mockResolvedValue("build");
	mocks.organization.mockResolvedValue({ slug: "fictional" });
	mocks.anchor.mockResolvedValue({ id: "anchor-1" });
	mocks.create.mockImplementation(async (_db, row) => row);
	mocks.consume.mockResolvedValue(true);
	mocks.gateway.mockResolvedValue({
		content: [{ type: "text", text: providerResult }],
	});
});
function appCall(
	args: unknown = input,
	{ ctx = context(), appSession = session, slot = resource } = {},
) {
	return callWorkspaceAppConnection(ctx, appSession, slot, args);
}
const collaborator = {
	ctx: context("user-2"),
	appSession: {
		...session,
		actorUserId: "user-2",
		principal: { kind: "user", id: "user-2" },
	} as WorkspaceAppSession,
};
function approvalRow() {
	return mocks.create.mock.lastCall![1];
}
async function parkAppCall(
	args: {
		appId: string;
		toolId: string;
		arguments: Record<string, unknown>;
	} = input,
	options?: Parameters<typeof appCall>[1],
) {
	const first = (await appCall(args, options)) as {
		approval: { approvalRequestId: string };
	};
	expect(first.approval).toMatchObject({ approved: false, status: "pending" });
	return { ...args, approvalRequestId: first.approval.approvalRequestId };
}
function resolveAppApproval(status = "approved", resolvedBy = "user-1") {
	mocks.get.mockResolvedValue({ ...approvalRow(), status, resolvedBy });
}

describe("runtime connection OS approval adapter", () => {
	it("parks an exact call and dispatches it once after approval with a data-free receipt", async () => {
		const approved = await parkAppCall();
		expect(mocks.gateway).not.toHaveBeenCalled();
		expect(mocks.ownToken).not.toHaveBeenCalled();
		expect(approvalRow().payload).toMatchObject({
			target: {
				workspaceId: resource.workspaceId,
				gadgetId: session.gadgetId,
				revisionId: session.revisionId,
				slot: resource.slot,
			},
			args: input.arguments,
		});

		resolveAppApproval();
		await appCall(approved);
		const [transport, method, request] = mocks.gateway.mock.lastCall!;
		expect(method).toBe("tools/call");
		expect(transport.headers).toMatchObject({
			"X-Tedix-Acting-User": "user-1",
			"X-Tedix-Kernel": "true",
			"X-Tedix-Tedi-Scopes": "connections.read",
		});
		expect(request).toMatchObject({
			name: input.toolId,
			arguments: input.arguments,
			_meta: {
				"tedix/expectedConnection": {
					providerId: resource.providerId,
					connectionInstanceId: "account-1",
					scope: "user",
					scopes: ["calendar.read"],
				},
			},
		});
		const { row, input: seen } = observation();
		expect(row).toMatchObject({
			gadgetId: session.gadgetId,
			revisionId: session.revisionId,
			status: "running",
			createdByKind: "user",
			createdById: "user-1",
		});
		expect(seen).toMatchObject({
			account: "personal",
			ownAccess: "own_account",
		});
		expect(mocks.settle).toHaveBeenCalledWith(expect.anything(), {
			organizationId: "org-1",
			executionId: row.id,
			status: "completed",
		});
		expect(JSON.stringify([row, mocks.settle.mock.lastCall![1]])).not.toContain(
			providerResult,
		);

		mocks.consume.mockResolvedValue(false);
		await appCall(approved);
		expect(mocks.gateway).toHaveBeenCalledTimes(1);
		expect(mocks.receipt).toHaveBeenCalledTimes(1);
	});

	it("runs a collaborator's call on their own account, never the owner's personal account", async () => {
		mocks.ownAccounts.mockResolvedValue([
			{ ...ownAccount, id: "other-account", providerId: "other-provider" },
			ownAccount,
		]);
		const approved = await parkAppCall(input, collaborator);
		expect(approvalRow().payload.initiatedByUserId).toBe("user-2");
		resolveAppApproval("approved", "user-2");
		await appCall(approved, collaborator);
		expect(mocks.ownAccounts).toHaveBeenCalledWith(expect.anything(), {
			userId: "user-2",
		});
		expect(mocks.account).not.toHaveBeenCalled();
		const [transport, , request] = mocks.gateway.mock.lastCall!;
		expect(transport.headers["X-Tedix-Acting-User"]).toBe("user-2");
		expect(request._meta["tedix/expectedConnection"]).toMatchObject({
			connectionInstanceId: ownAccount.id,
			scope: "user",
		});
	});

	it.each(["pending", "rejected", "cancelled", "expired"])(
		"refuses %s approvals before dispatch",
		async (status) => {
			const approved = await parkAppCall();
			resolveAppApproval(status);
			expect(await appCall(approved)).toMatchObject({
				approval: { approved: false, status },
			});
			expect(mocks.gateway).not.toHaveBeenCalled();
			expect(mocks.consume).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ slot: "other-slot" },
		{ providerResourceId: "other-calendar" },
		{ connectionInstanceId: "other-account" },
		{ status: "removed" },
		{ personalOwnerUserId: "other-owner" },
		{ organizationId: "org-2" },
		{ workspaceId: "other-workspace" },
		{ requiredScopes: "[]" },
	])("refuses revoked or changed resource %j", async (patch) => {
		const approved = await parkAppCall();
		resolveAppApproval();
		const slot = { ...resource, ...patch } as OsWorkspaceResourceRow;
		await expect(appCall(approved, { slot })).rejects.toThrow();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it("refuses a disconnected account and a removed tool on retry", async () => {
		const approved = await parkAppCall();
		resolveAppApproval();
		mocks.account.mockResolvedValueOnce(undefined);
		await expect(appCall(approved)).rejects.toThrow();
		mocks.surface.mockResolvedValue({ ...surface(), tools: [] });
		await expect(appCall(approved)).rejects.toThrow();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it("refuses a read-only Drive write before approval or provider dispatch", async () => {
		const slot = {
			...resource,
			providerId: "google-drive",
			providerAccess: { canRead: true, canWrite: false },
		};
		const app = surface({ slot });
		app.tools[0]!.annotations.readOnlyHint = false;
		mocks.surface.mockResolvedValue(app);
		await expect(appCall(input, { slot })).rejects.toThrow("read-only");
		expect(mocks.create).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it("lets a plain workspace builder approve a collaborator's use of the shared account", async () => {
		mocks.member.mockResolvedValue({ status: "active", role: "member" });
		const options = { ...collaborator, slot: sharedSlot };
		mocks.surface.mockResolvedValue(surface({ slot: sharedSlot }));
		const approved = await parkAppCall(input, options);
		resolveAppApproval("approved", "user:user-3");
		await appCall(approved, options);
		expect(mocks.gateway).toHaveBeenCalledTimes(1);
		expect(mocks.role).toHaveBeenCalledWith(
			expect.anything(),
			"workspace-1",
			"user-3",
		);
		expect(mocks.account).toHaveBeenCalledWith(
			expect.anything(),
			{ organizationId: "org-1" },
			"account-1",
			resource.providerId,
		);
		expect(mocks.ownAccounts).not.toHaveBeenCalled();
	});

	it("refuses anyone else's approval of a personal-account call", async () => {
		mocks.ownAccounts.mockResolvedValue([ownAccount]);
		const approved = await parkAppCall(input, collaborator);
		resolveAppApproval("approved", "user:user-1");
		expect(await appCall(approved, collaborator)).toMatchObject({
			approval: { approved: false },
		});
		expect(mocks.consume).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it("binds approval to the account's current grant and app revision", async () => {
		const approved = await parkAppCall();
		resolveAppApproval();
		mocks.account.mockResolvedValueOnce({
			...ownerAccount,
			tokenIds: ["replacement-grant"],
		});
		await expect(appCall(approved)).rejects.toThrow();
		const appSession = { ...session, revisionId: "revision-2" };
		await expect(appCall(approved, { appSession })).rejects.toThrow();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it("rejects an unmapped account-wide tool", async () => {
		const app = surface();
		Object.assign(app.tools[0]!.config, {
			personalResourceBinding: {
				operation: "read",
				resourceType: "calendar",
				target: "account",
			},
		});
		mocks.surface.mockResolvedValue(app);
		await expect(appCall()).rejects.toThrow();
		expect(mocks.create).not.toHaveBeenCalled();
	});
});

/** An organization Notion page slot read by a member who is not an admin of Notion. */
const NOTION_PAGE = "0c5a8f5e-1d2b-4c3a-9e8f-7a6b5c4d3e2f";
const notionPage = {
	...resource,
	slot: "roadmap",
	providerId: "notion",
	connectionScope: "tenant",
	personalOwnerUserId: null,
	connectionInstanceId: "org-notion",
	resourceType: "page",
	providerResourceId: NOTION_PAGE,
	requiredScopes: "[]",
} as OsWorkspaceResourceRow;
const notionInput = {
	appId: "app-1",
	toolId: "get_page",
	arguments: { page_id: NOTION_PAGE },
};
function observation() {
	const row = mocks.receipt.mock.lastCall![1];
	return {
		row,
		input: JSON.parse(row.input),
		policy: JSON.parse(row.policyDecision),
	};
}

describe("app connection own-access checks", () => {
	const fetchMock = vi.fn();
	const notionOptions = { ...collaborator, slot: notionPage };
	function useDocumentStore(slot = notionPage) {
		mocks.surface.mockResolvedValue(
			surface({
				slot,
				toolId: notionInput.toolId,
				path: "page_id",
				scopes: [],
			}),
		);
	}
	beforeEach(() => {
		vi.stubGlobal("fetch", fetchMock);
		fetchMock.mockReset();
		useDocumentStore();
		mocks.account.mockResolvedValue({ ...ownerAccount, id: "org-notion" });
		mocks.ownToken.mockResolvedValue({ accessToken: "member-token" });
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});
	function linkOwnNotion() {
		mocks.ownAccounts.mockResolvedValue([
			{ ...ownAccount, id: "member-notion", providerId: "notion" },
		]);
	}
	async function dispatchApprovedRead(slot = notionPage) {
		const options = { ...notionOptions, slot };
		const approved = await parkAppCall(notionInput, options);
		resolveAppApproval("approved", "user-2");
		await appCall(approved, options);
	}

	it("refuses a member whose own Notion account cannot open the page", async () => {
		linkOwnNotion();
		fetchMock.mockResolvedValue(
			new Response('{"code":"object_not_found"}', { status: 404 }),
		);
		await expect(appCall(notionInput, notionOptions)).rejects.toThrow(
			/Your own notion account cannot open this resource/,
		);
		expect(mocks.ownToken).toHaveBeenCalledWith(
			expect.anything(),
			{ userId: "user-2" },
			"notion",
			"member-notion",
		);
		const [url, options] = fetchMock.mock.lastCall!;
		expect(url).toBe(
			`https://api.notion.com/v1/blocks/${NOTION_PAGE.replaceAll("-", "")}`,
		);
		expect(options.headers).toMatchObject({
			Authorization: "Bearer member-token",
		});
		expect(mocks.create).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
		const { row, input: seen, policy } = observation();
		expect(row.status).toBe("denied");
		expect(seen).toMatchObject({
			account: "organization",
			ownAccess: "no_access",
			mode: "enforce",
			containsRestrictedData: true,
		});
		expect(policy.allowed).toBe(false);
	});

	it("fails closed before HTTP when the Notion profile rejects the page id", async () => {
		linkOwnNotion();
		const partialUuid = NOTION_PAGE.replace("-", "");
		const slot = { ...notionPage, providerResourceId: partialUuid };
		const args = { ...notionInput, arguments: { page_id: partialUuid } };
		await expect(appCall(args, { ...notionOptions, slot })).rejects.toThrow(
			/could not be confirmed/,
		);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(observation().input.ownAccess).toBe("check_failed");
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it("fails closed when the member has no linked Notion account", async () => {
		await expect(appCall(notionInput, notionOptions)).rejects.toThrow(
			/Link your own notion account/,
		);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(observation().input.ownAccess).toBe("no_linked_account");
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it("fails closed when the Notion check itself fails", async () => {
		linkOwnNotion();
		fetchMock.mockResolvedValue(new Response("", { status: 502 }));
		await expect(appCall(notionInput, notionOptions)).rejects.toThrow(
			/could not be confirmed/,
		);
		expect(observation().input.ownAccess).toBe("check_failed");
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it("leaves a service-account connection unaffected", async () => {
		const billing = { ...notionPage, providerId: "fictional-billing" };
		useDocumentStore(billing);
		mocks.provider.mockResolvedValue({
			id: "fictional-billing",
			category: "commerce",
		});
		await dispatchApprovedRead(billing);
		expect(mocks.gateway).toHaveBeenCalledTimes(1);
		expect(mocks.ownAccounts).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
		expect(observation().input).toMatchObject({
			ownAccess: "not_checked",
			containsRestrictedData: true,
		});
	});

	it("honours an org admin who turned the check off for a document store", async () => {
		mocks.organization.mockResolvedValue({
			slug: "fictional",
			metadata: {
				connectionAccessChecks: [
					{ connectionInstanceId: "org-notion", checkEachPersonsAccess: false },
				],
			},
		});
		await dispatchApprovedRead();
		expect(mocks.gateway).toHaveBeenCalledTimes(1);
		expect(fetchMock).not.toHaveBeenCalled();
		expect(observation().input.checkEachPersonsAccess.source).toBe("admin");
	});
});

describe("workspace agent linked account reads", () => {
	const tedi = { kind: "tedi", tediId: "tedi-1" } as const;
	const schedule = { kind: "schedule" } as const;
	const request = {
		organizationId: "org-1",
		workspaceId: "workspace-1",
		resourceId: "resource-1",
		toolName: "list_events",
		args: input.arguments,
		conversationId: "conversation-1",
		actor: { kind: "user" as const, id: "user-2" },
	};
	const env = () =>
		({
			...context().env,
			DB: {
				withSession: () => ({
					prepare: vi.fn(),
					batch: vi.fn(),
					getBookmark: () => null,
				}),
			},
		}) as unknown as CloudflareEnv;
	beforeEach(() => {
		mocks.workspace.mockResolvedValue({
			id: "workspace-1",
			organizationId: "org-1",
			status: "active",
		});
		mocks.outputQuery.mockResolvedValue({ ...resource });
		mocks.membership.mockResolvedValue({ status: "active", role: "member" });
		mocks.member.mockResolvedValue({ status: "active", role: "member" });
		mocks.role.mockResolvedValue("build");
		mocks.runtimeRole.mockResolvedValue("build");
		mocks.findTool.mockResolvedValue({
			appId: input.appId,
			toolId: input.toolId,
		});
		mocks.approvalTool.mockResolvedValue(surface().tools[0]);
		mocks.ownAccounts.mockResolvedValue([ownAccount]);
	});
	async function read(overrides: Record<string, unknown> = {}) {
		return readLinkedWorkspaceAccount(env(), { ...request, ...overrides });
	}
	function tenant() {
		mocks.outputQuery.mockResolvedValue(sharedSlot);
		mocks.surface.mockResolvedValue(surface({ slot: sharedSlot }));
	}
	it("re-reads membership and role for every personal read and uses the acting person's own account", async () => {
		expect(await read()).toMatchObject({ status: "ok" });
		expect(mocks.membership).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
			"user-2",
		);
		expect(mocks.role).toHaveBeenCalledWith(
			expect.anything(),
			"workspace-1",
			"user-2",
		);
		expect(mocks.account).not.toHaveBeenCalled();
		const [transport, , wire] = mocks.gateway.mock.lastCall!;
		expect(transport.headers["X-Tedix-Acting-User"]).toBe("user-2");
		expect(wire._meta).toMatchObject({
			"tedix/expectedToolConfig": expect.any(String),
			"tedix/expectedConnection": {
				connectionInstanceId: ownAccount.id,
				scope: "user",
			},
		});
		const { row, input: seen } = observation();
		expect(row).toMatchObject({
			gadgetId: "conversation:conversation-1",
			createdByKind: "user",
			createdById: "user-2",
		});
		expect(seen).toMatchObject({
			conversationId: request.conversationId,
			actor: request.actor,
		});
		mocks.role.mockResolvedValueOnce("use");
		expect(await read()).toMatchObject({ status: "refused" });
		mocks.membership.mockResolvedValue({ status: "suspended" });
		expect(await read()).toMatchObject({ status: "refused" });
		expect(mocks.gateway).toHaveBeenCalledTimes(1);
	});
	it.each([
		{
			actor: schedule,
			createdByKind: "service",
			createdById: "workspace-agent:conversation-1",
		},
		{ actor: tedi, createdByKind: "tedi", createdById: tedi.tediId },
	])(
		"allows a $actor.kind to read the organization account",
		async ({ actor, createdByKind, createdById }) => {
			tenant();
			expect(await read({ actor })).toMatchObject({ status: "ok" });
			expect(mocks.ownAccounts).not.toHaveBeenCalled();
			const headers = mocks.gateway.mock.calls[0]![0].headers;
			expect(headers).not.toHaveProperty("X-Tedix-Acting-User");
			expect(headers["X-Tedix-Tedi-Id"]).toBe(
				"tediId" in actor ? actor.tediId : undefined,
			);
			const { row, input: seen } = observation();
			expect(row).toMatchObject({ createdByKind, createdById });
			expect(seen).toMatchObject({ actor });
		},
	);
	it.each([null, "use"])(
		"refuses a tedi with workspace role %s before reaching the account",
		async (role) => {
			tenant();
			mocks.runtimeRole.mockResolvedValue(role);
			expect(await read({ actor: tedi })).toMatchObject({ status: "refused" });
			expect(mocks.outputQuery).not.toHaveBeenCalled();
			expect(mocks.gateway).not.toHaveBeenCalled();
		},
	);
	it.each([schedule, tedi])(
		"refuses personal reads for a $kind",
		async (actor) => {
			expect(await read({ actor })).toMatchObject({ status: "refused" });
			expect(mocks.account).not.toHaveBeenCalled();
			expect(mocks.ownAccounts).not.toHaveBeenCalled();
			expect(mocks.gateway).not.toHaveBeenCalled();
		},
	);
	it("returns the personal connect link without using the owner's account", async () => {
		mocks.ownAccounts.mockResolvedValue([]);
		expect(await read()).toEqual({
			status: "not_connected",
			providerId: resource.providerId,
			scope: "user",
			connectPath: `/account/connections?connect=${resource.providerId}`,
		});
		expect(mocks.create).not.toHaveBeenCalled();
		expect(mocks.account).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it("refuses a resource that survives only in the core index", async () => {
		mocks.resource.mockResolvedValue(resource);
		mocks.outputQuery.mockResolvedValue(undefined);
		expect(await read()).toMatchObject({ status: "refused" });
		expect(mocks.resource).not.toHaveBeenCalled();
		expect(mocks.findTool).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	function pendingApproval(by: string) {
		const row = { ...approvalRow(), status: "pending" };
		mocks.get.mockResolvedValue(row);
		mocks.resolveApproval.mockImplementation(async (_db, _id, data) =>
			Object.assign(row, data),
		);
		const replay = { approvalRequestId: row.id as string };
		const { organizationId, workspaceId, conversationId } = request;
		function decide(overrides: Record<string, unknown> = {}) {
			return decideLinkedWorkspaceAccountApproval(env(), {
				organizationId,
				workspaceId,
				conversationId,
				...replay,
				by,
				decision: "approve",
				...overrides,
			});
		}
		return { replay, decide };
	}

	it("queues an exact write, authorizes its decision and consumes it only at gateway dispatch", async () => {
		const writable = {
			...resource,
			providerAccess: { canRead: true, canWrite: true },
		};
		mocks.outputQuery.mockResolvedValue(writable);
		const app = surface();
		const tool = app.tools[0]!;
		tool.annotations.readOnlyHint = false;
		tool.config.connectionReadOnly = false;
		tool.config.personalResourceBinding.operation = "write";
		mocks.surface.mockResolvedValue(app);
		const write = (overrides: Record<string, unknown> = {}) =>
			read({ operation: "write", ...overrides });
		expect(await write()).toMatchObject({ status: "approval_required" });
		expect(mocks.gateway).not.toHaveBeenCalled();
		const { replay, decide } = pendingApproval("user-2");
		expect(await decide({ by: "other" })).toMatchObject({ status: "refused" });
		expect(mocks.resolveApproval).not.toHaveBeenCalled();
		expect(await decide()).toEqual({ status: "approved" });
		mocks.gateway.mockImplementation(async (_transport, _method, wire) => {
			const approval = await call(
				requestOwnerToolApproval,
				{
					organizationId: request.organizationId,
					userId: "user-2",
					appSlug: app.app.slug,
					toolId: tool.toolId,
					target: wire._meta["com.tedix/workspaceConnectionTarget"],
					args: wire.arguments,
					approvalRequestId: wire._meta["com.tedix/approvalRequestId"],
				},
				{
					context: {
						...context("user-2"),
						authType: "service-binding",
						headers: new Headers({ "X-Service-Binding": "true" }),
					},
				},
			);
			return approval.approved
				? { content: [{ type: "text", text: "saved" }] }
				: { isError: true };
		});
		expect(
			await write({
				...replay,
				args: { calendarId: "calendar-1", title: "changed" },
			}),
		).toMatchObject({ status: "refused" });
		expect(mocks.consume).not.toHaveBeenCalled();
		expect(await write(replay)).toMatchObject({ status: "ok" });
		expect(mocks.consume).toHaveBeenCalledTimes(1);
		expect(
			mocks.gateway.mock.calls.at(-1)![0].headers["X-Tedix-Tedi-Scopes"],
		).toBe("connections.execute");
		mocks.consume.mockResolvedValue(false);
		expect(await write(replay)).toMatchObject({ status: "refused" });
		mocks.outputQuery.mockResolvedValue({
			...writable,
			providerAccess: { canWrite: false },
		});
		const calls = mocks.gateway.mock.calls.length;
		expect(await write(replay)).toMatchObject({ status: "refused" });
		expect(mocks.gateway).toHaveBeenCalledTimes(calls);
	});

	/** Holds a person's read of the organization account unless `personal` is set. */
	async function pendingRead({ personal = false } = {}) {
		if (!personal) tenant();
		const tool = surface().tools[0]!;
		mocks.approvalTool.mockResolvedValue({
			...tool,
			config: { ...tool.config, approvalPolicy: "always" },
		});
		const result = await read();
		const pending = pendingApproval("builder-1");
		expect(result).toEqual({
			status: "approval_required",
			approvalId: pending.replay.approvalRequestId,
		});
		expect(mocks.gateway).not.toHaveBeenCalled();
		return pending;
	}

	it("records an authorized tray approval and replays as the original actor", async () => {
		const { decide, replay } = await pendingRead();
		expect(await read(replay)).toEqual({
			status: "approval_required",
			approvalId: replay.approvalRequestId,
		});
		expect(await decide()).toEqual({ status: "approved" });
		expect(mocks.resolveApproval).toHaveBeenCalledWith(
			expect.anything(),
			replay.approvalRequestId,
			{ status: "approved", resolvedBy: "user:builder-1" },
		);
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				actorId: "user:builder-1",
				action: "approval.approved",
			}),
		);
		expect(mocks.gateway).not.toHaveBeenCalled();
		expect(await read(replay)).toMatchObject({ status: "ok" });
		expect(mocks.gateway.mock.calls[0]![0].headers).toMatchObject({
			"X-Tedix-Acting-User": "user-2",
		});
		expect(mocks.consume).toHaveBeenCalledTimes(1);
	});

	it("lets only the account's own person decide a personal read", async () => {
		const { decide, replay } = await pendingRead({ personal: true });
		expect(await decide()).toMatchObject({ status: "refused" });
		expect(mocks.resolveApproval).not.toHaveBeenCalled();
		expect(await decide({ by: "user-2" })).toEqual({ status: "approved" });
		expect(await read(replay)).toMatchObject({ status: "ok" });
	});

	it("records a denial and refuses replay even if the rule is later removed", async () => {
		const { decide, replay } = await pendingRead();
		expect(await decide({ decision: "deny" })).toEqual({ status: "denied" });
		mocks.approvalTool.mockResolvedValue(surface().tools[0]);
		expect(await read(replay)).toMatchObject({ status: "refused" });
		expect(mocks.consume).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it.each([
		{ decision: "approve", storedStatus: "approved", status: "approved" },
		{ decision: "deny", storedStatus: "rejected", status: "denied" },
	])(
		"returns the stored $decision decision when the audit insert fails",
		async ({ decision, storedStatus, status }) => {
			const { decide, replay } = await pendingRead();
			using log = vi.spyOn(console, "error").mockImplementation(() => {});
			mocks.audit.mockRejectedValueOnce(new Error("audit insert failed"));

			expect(await decide({ decision })).toEqual({ status });
			expect(await mocks.get()).toMatchObject({ status: storedStatus });
			expect(log).toHaveBeenCalledWith(
				"workspace_connection_decision_audit_failed",
				{
					organizationId: request.organizationId,
					approvalRequestId: replay.approvalRequestId,
					status: storedStatus,
				},
			);
		},
	);

	it("refuses a tray decision without current authority or the original conversation", async () => {
		const { decide } = await pendingRead();
		mocks.membership.mockResolvedValue({ status: "suspended" });
		expect(await decide()).toMatchObject({ status: "refused" });
		mocks.membership.mockResolvedValue({ status: "active", role: "member" });
		mocks.role.mockResolvedValue("use");
		expect(await decide()).toMatchObject({ status: "refused" });
		mocks.role.mockResolvedValue("build");
		expect((await decide({ conversationId: "other-chat" })).status).toBe(
			"refused",
		);
		expect(mocks.resolveApproval).not.toHaveBeenCalled();
	});

	it.each([
		["actor", { actor: { kind: "user", id: "user-3" } }],
		["arguments", { args: { ...request.args, limit: 10 } }],
		["conversation", { conversationId: "other-chat" }],
		["workspace", { workspaceId: "other-workspace" }],
		["resource", { resourceId: "other-resource" }],
		["account", {}],
	])("refuses replay with a changed %s", async (binding, overrides) => {
		const { decide, replay } = await pendingRead();
		expect(await decide()).toEqual({ status: "approved" });
		const shared = await mocks.outputQuery();
		if (binding === "workspace")
			mocks.outputQuery.mockResolvedValue({
				...shared,
				workspaceId: "other-workspace",
			});
		if (binding === "resource")
			mocks.outputQuery.mockResolvedValue({
				...shared,
				id: "other-resource",
			});
		if (binding === "account")
			mocks.account.mockResolvedValue({
				...ownerAccount,
				id: "replacement-account",
			});
		expect(await read({ ...replay, ...overrides })).toMatchObject({
			status: "refused",
			message: expect.stringContaining("different call"),
		});
		expect(mocks.consume).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it.each([
		{ enabled: false },
		{ annotations: { readOnlyHint: false } },
		{ config: { ...surface().tools[0]!.config, auth: { type: "none" } } },
	])(
		"refuses a tool that fails the approval router recheck: %j",
		async (change) => {
			tenant();
			mocks.approvalTool.mockResolvedValue({
				...surface().tools[0],
				...change,
			});
			expect(await read({ actor: tedi })).toMatchObject({
				status: "refused",
				message:
					"Only a checked workspace connection read may use this approval path",
			});
			expect(mocks.create).not.toHaveBeenCalled();
			expect(mocks.gateway).not.toHaveBeenCalled();
		},
	);
	it.each([null, "view"])(
		"refuses a person whose current workspace role is %s",
		async (role) => {
			mocks.role.mockResolvedValue(role);
			expect(await read()).toMatchObject({ status: "refused" });
			expect(mocks.gateway).not.toHaveBeenCalled();
		},
	);
	it.each([undefined, { status: "invited" }])(
		"requires active organization membership: %j",
		async (member) => {
			mocks.membership.mockResolvedValue(member);
			expect(await read()).toMatchObject({ status: "refused" });
			expect(mocks.role).not.toHaveBeenCalled();
			expect(mocks.gateway).not.toHaveBeenCalled();
		},
	);
	it.each([undefined, { status: "archived" }])(
		"refuses unavailable workspaces: %j",
		async (workspace) => {
			mocks.workspace.mockResolvedValue(workspace);
			expect(await read()).toMatchObject({ status: "refused" });
			expect(mocks.gateway).not.toHaveBeenCalled();
		},
	);
	it("refuses an ambiguous tool lookup", async () => {
		mocks.findTool.mockResolvedValue(undefined);
		expect(await read()).toMatchObject({ status: "refused" });
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it.each([
		{ providerId: "tedix" },
		{ connectionInstanceId: null },
		{ connectionScope: "invalid" },
		{ requiredScopes: "invalid" },
		{ providerAccess: { canRead: false } },
		{ resourceType: "other" },
	])("shares the resource refusal checks: %j", async (change) => {
		mocks.outputQuery.mockResolvedValue({ ...resource, ...change });
		expect(await read()).toMatchObject({ status: "refused" });
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	const checkedTool = surface().tools[0]!;
	const config = checkedTool.config;
	it.each([
		{ toolId: "different_tool" },
		{ config: undefined },
		{ enabled: false },
		{ annotations: { readOnlyHint: false } },
		{ annotations: { readOnlyHint: true, destructiveHint: true } },
		{ config: { ...config, transport: "rpc" } },
		{ config: { ...config, connectionReadOnly: false } },
		{ config: { ...config, auth: { type: "none" } } },
		{ config: { ...config, auth: { ...config.auth, connectionId: "other" } } },
		{ config: { ...config, personalResourceBinding: undefined } },
		{
			config: {
				...config,
				personalResourceBinding: {
					...config.personalResourceBinding,
					operation: "write",
				},
			},
		},
	])("shares the tool refusal checks: %j", async (change) => {
		const app = surface();
		mocks.surface.mockResolvedValue({
			...app,
			tools: [{ ...checkedTool, ...change }],
		});
		expect(await read()).toMatchObject({ status: "refused" });
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it.each([
		{ connectionProviderId: "other" },
		{ connectionInstanceId: "other" },
		{ connectionScope: "tenant" },
	])("refuses a changed connection route: %j", async (route) => {
		const app = surface();
		Object.assign(app.app.metadata.mcpConfig, route);
		mocks.surface.mockResolvedValue(app);
		expect(await read()).toMatchObject({ status: "refused" });
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it("keeps own-access enforcement for scheduled organization reads", async () => {
		tenant();
		mocks.organization.mockResolvedValue({
			slug: "fictional",
			metadata: {
				connectionAccessChecks: [
					{ connectionInstanceId: "account-1", checkEachPersonsAccess: true },
				],
			},
		});
		expect(await read({ actor: schedule })).toMatchObject({
			status: "refused",
			message: expect.stringContaining("checks each person's"),
		});
		expect(mocks.receipt.mock.calls[0]![1]).toMatchObject({ status: "denied" });
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it.each([
		["BAD_REQUEST", "Enter a valid date range."],
		["NOT_FOUND", "The linked calendar no longer exists."],
		["CONFLICT", "The linked calendar changed. Try again."],
	])(
		"returns the connection call's %s refusal message",
		async (code, message) => {
			mocks.gateway.mockRejectedValue(new ORPCError(code, { message }));
			expect(await read()).toEqual({ status: "refused", message });
		},
	);
	it("settles failed reads without exposing internal errors", async () => {
		mocks.gateway.mockRejectedValue(new Error("private error details"));
		expect(await read()).toMatchObject({
			status: "refused",
			message: expect.not.stringContaining("private error"),
		});
		expect(mocks.settle).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ status: "failed" }),
		);
	});
	it.each([
		{ actor: { kind: "user", id: "user-2", role: "owner" } },
		{ actor: { kind: "tedi" } },
		{ actor: { kind: "schedule", tediId: tedi.tediId } },
		{ resource },
	])("rejects caller-supplied authority: %j", async (change) => {
		expect(await read(change)).toMatchObject({ status: "refused" });
		expect(mocks.workspace).not.toHaveBeenCalled();
	});
});

describe("shared workspace connection refusal boundaries", () => {
	it.each([
		"machine",
		"missing user",
		"non-user principal",
		"different principal",
		"different actor",
		"use role",
		"preview",
	])("refuses an app session with %s", async (change) => {
		const ctx = context();
		let actor = { ...session };
		if (change === "machine") ctx.authType = "service-binding";
		if (change === "missing user") delete ctx.user;
		if (change === "non-user principal")
			actor = {
				...actor,
				principal: { kind: "service", id: "service-1" },
			} as WorkspaceAppSession;
		if (change === "different principal")
			actor.principal = { kind: "user", id: "user-2" };
		if (change === "different actor") actor.actorUserId = "user-2";
		if (change === "use role") actor.role = "use";
		if (change === "preview") actor.previewId = "preview-1";
		await expect(appCall(input, { ctx, appSession: actor })).rejects.toThrow();
		expect(mocks.surface).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it.each([
		undefined,
		{ tokenIds: [], tokenSub: "subject" },
		{ tokenIds: ["grant"], tokenSub: null },
	])("refuses a missing account grant: %j", async (account) => {
		mocks.account.mockResolvedValue(account);
		await expect(appCall()).rejects.toThrow();
		expect(mocks.create).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it.each([
		{ paths: [["calendarId"]], args: {} },
		{ paths: [["calendarId"]], args: { calendarId: "other" } },
		{ paths: [["calendarId"]], args: { calendarId: ["calendar-1", "other"] } },
		{ paths: [["items", "*", "id"]], args: { items: [] } },
		{ paths: [["items", "*", "id"]], args: { items: "calendar-1" } },
		{
			paths: [["items", "*", "id"]],
			args: { items: Array.from({ length: 51 }, () => ({ id: "calendar-1" })) },
		},
		{
			paths: [["items", "*", "id"]],
			args: { items: [{ id: "calendar-1" }, { id: "other" }] },
		},
		{ paths: [["nested", "id"]], args: { nested: ["calendar-1"] } },
		{ paths: [["nested", "id"]], args: { nested: null } },
		{
			paths: [["constructor", "id"]],
			args: { constructor: { id: "calendar-1" } },
		},
		{
			paths: [["calendarId"], ["secondId"]],
			args: { calendarId: "calendar-1", secondId: "other" },
		},
	])(
		"refuses every mismatched resource argument: %j",
		async ({ paths, args }) => {
			const app = surface();
			app.tools[0]!.config.personalResourceBinding.paths = paths;
			mocks.surface.mockResolvedValue(app);
			await expect(appCall({ ...input, arguments: args })).rejects.toThrow();
			expect(mocks.create).not.toHaveBeenCalled();
			expect(mocks.gateway).not.toHaveBeenCalled();
		},
	);
	it("accepts a bounded wildcard only when every element points to the linked resource", async () => {
		const app = surface();
		app.tools[0]!.config.personalResourceBinding.paths = [["items", "*", "id"]];
		mocks.surface.mockResolvedValue(app);
		const args = { items: [{ id: "calendar-1" }, { id: "calendar-1" }] };
		await parkAppCall({ ...input, arguments: args });
		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
});
