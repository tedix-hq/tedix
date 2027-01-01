import "@tedix/db/test/register-mocked-d1-client";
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
	defaultAccount: vi.fn(),
	recordStanding: vi.fn(),
	findStanding: vi.fn(),
	standingNames: vi.fn(),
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
vi.mock("@tedix/db/queries/audit/write", async (load) => ({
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
	getOsWorkspaceResourceCopy: mocks.resource,
}));
vi.mock("@tedix/db/queries/os-workspace-access/roles", async (load) => ({
	...(await load<object>()),
	readWorkspaceSessionRole: mocks.role,
	readWorkspaceRuntimeRole: mocks.runtimeRole,
}));
vi.mock("@tedix/db/queries/tools/discovery", async (load) => ({
	...(await load<object>()),
	findWorkspaceConnectionTool: mocks.findTool,
	listWorkspaceStandingToolNames: mocks.standingNames,
}));
vi.mock("@tedix/db/queries/tools/app-tools", async (load) => ({
	...(await load<object>()),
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
vi.mock("@tedix/db/queries/organizations/records", async (load) => ({
	...(await load<object>()),
	getOrganizationById: mocks.organization,
}));
vi.mock("@tedix/db/queries/approvals/create", async (load) => ({
	...(await load<object>()),
	createApprovalRequestWithAudit: mocks.create,
}));
vi.mock("@tedix/db/queries/approvals/resolve", async (load) => ({
	...(await load<object>()),
	resolveApprovalRequest: mocks.resolveApproval,
}));
vi.mock("@tedix/db/queries/approval-reads", async (load) => ({
	...(await load<object>()),
	getApprovalRequestById: mocks.get,
}));
vi.mock("@tedix/db/queries/owner-tool-approvals/consumption", async (load) => ({
	...(await load<object>()),
	consumeOwnerToolApproval: mocks.consume,
}));
vi.mock("@tedix/db/queries/owner-tool-approvals/lookup", async (load) => ({
	...(await load<object>()),
	findPendingOwnerToolApproval: mocks.pending,
	getApprovalAnchor: mocks.anchor,
}));
vi.mock("../lib/first-party-mcp", () => ({
	requestFirstPartyMcp: mocks.gateway,
}));
vi.mock("./os-app-connection-account", async (load) => ({
	...(await load<typeof import("./os-app-connection-account")>()),
	resolveWorkspaceDefaultAccount: mocks.defaultAccount,
}));
vi.mock("@tedix/db/queries/mcp-grants", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/mcp-grants")>()),
	recordWorkspaceConnectionGrant: mocks.recordStanding,
	findWorkspaceConnectionGrant: mocks.findStanding,
}));
import { reviewWorkspaceStandingAccess } from "./workspace-standing-access";
// Load the real governance router during test collection so the first case
// measures the adapter call without Vite's cold transform of the router graph.
import { requestOwnerToolApproval } from "../rpc/routers/mcp-governance-owner-approval";
import { resolveWorkspaceStandingAccess } from "../rpc/routers/mcp-governance-workspace-standing-access";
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
const refusedByGateway = {
	isError: true,
	content: [{ type: "text", text: "This write needs its own approval." }],
	_meta: { "tedix/notDispatched": true },
};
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
			SECRETS_MASTER_KEY: "test-only-workspace-dispatch-key",
			MCP_URL: "https://mcp.example.test",
			MCP_SERVICE: { fetch: vi.fn() },
		} as unknown as CloudflareEnv,
	});
}
function surface({
	slot = resource,
	toolId = input.toolId,
	paths = [["calendarId"]],
	scopes = ["calendar.read"],
	accountTarget = false,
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
						...(accountTarget ? { target: "account" } : { paths }),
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
	it("dispatches an approved app call at most once and records a data-free receipt", async () => {
		const approved = await parkAppCall();
		expect(mocks.gateway).not.toHaveBeenCalled();

		resolveAppApproval();
		await appCall(approved);
		const [transport, method, request] = mocks.gateway.mock.lastCall!;
		expect(method).toBe("tools/call");
		expect(transport.headers).toMatchObject({
			"X-Tedix-Acting-User": "user-1",
			"X-Tedix-Tedi-Scopes": "connections.read",
		});
		expect(request).toMatchObject({
			name: input.toolId,
			arguments: input.arguments,
			_meta: {
				"tedix/expectedToolConfig": expect.any(String),
				"tedix/expectedConnection": {
					providerId: resource.providerId,
					connectionInstanceId: "account-1",
					scope: "user",
					scopes: ["calendar.read"],
				},
			},
		});
		const { row } = observation();
		expect(row).toMatchObject({
			gadgetId: session.gadgetId,
			revisionId: session.revisionId,
			status: "running",
			createdByKind: "user",
			createdById: "user-1",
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

	it("uses the collaborator's own account and requires their own approval", async () => {
		mocks.ownAccounts.mockResolvedValue([
			{ ...ownAccount, id: "other-account", providerId: "other-provider" },
			ownAccount,
		]);
		const approved = await parkAppCall(input, collaborator);
		resolveAppApproval("approved", "user:user-1");
		expect(await appCall(approved, collaborator)).toMatchObject({
			approval: { approved: false },
		});
		expect(mocks.consume).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();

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

	it.each([
		{ slot: "other-slot" },
		{ status: "removed" },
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

	it("refuses a removed tool on retry", async () => {
		const approved = await parkAppCall();
		resolveAppApproval();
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

	it("refuses a tool whose address cannot be called before asking for approval", async () => {
		const app = surface();
		Object.assign(app.tools[0]!.config, {
			transport: "external",
			baseUrl: "https://provider.example",
			endpoint: "calendars/{calendarId}/{eventId}",
		});
		mocks.surface.mockResolvedValue(app);
		await expect(appCall()).rejects.toThrow(
			"Missing REST path parameter: eventId",
		);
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
				paths: [["page_id"]],
				scopes: [],
			}),
		);
	}
	beforeEach(() => {
		vi.stubGlobal("fetch", fetchMock);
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

	it("discards a successful access check if the reader reconnected during the probe", async () => {
		linkOwnNotion();
		fetchMock.mockImplementationOnce(async () => {
			mocks.ownAccounts.mockResolvedValue([
				{
					...ownAccount,
					id: "member-notion",
					providerId: "notion",
					tokenIds: ["replacement"],
				},
			]);
			return new Response("{}");
		});
		await expect(appCall(notionInput, notionOptions)).rejects.toThrow();
		expect(observation().row.status).toBe("denied");
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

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
		const [, options] = fetchMock.mock.lastCall!;
		expect(options.headers).toMatchObject({
			Authorization: "Bearer member-token",
		});
		expect(mocks.create).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
		const { row, input: seen } = observation();
		expect(row.status).toBe("denied");
		expect(seen.ownAccess).toBe("no_access");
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
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it("fails closed when the member has no linked Notion account", async () => {
		await expect(appCall(notionInput, notionOptions)).rejects.toThrow(
			/Link your own notion account/,
		);
		expect(fetchMock).not.toHaveBeenCalled();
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
	const schedule = { kind: "schedule", personId: "user-2" } as const;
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
	it("requires a matching preview before recording a standing permission", async () => {
		const slot = {
			...sharedSlot,
			resourceType: "account",
			connectionInstanceId: null,
		};
		const configured = surface({ slot });
		const original = configured.tools[0]!;
		const tool = {
			...original,
			writeCapability: "write",
			annotations: { readOnlyHint: false },
			meta: {
				"com.tedix/policy": {
					declared: true,
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
			config: {
				...original.config,
				connectionReadOnly: false,
				workspaceStandingAction: {
					label: "Add a draft entry",
					arguments: {
						version: 1,
						schema: {
							type: "object",
							properties: {},
							additionalProperties: false,
						},
					},
				},
			},
		};
		mocks.surface.mockResolvedValue({
			app: { ...configured.app, id: input.appId },
			tools: [tool],
		});
		const account = { accountRevisionDigest: "account-revision-1" };
		mocks.defaultAccount.mockResolvedValue(account);
		const selection = { tools: [input.toolId] };
		const preview = await reviewWorkspaceStandingAccess(
			context(),
			slot,
			"owner-1",
			selection,
		);
		expect(preview.actions).toEqual([
			{ tool: input.toolId, label: "Add a draft entry" },
		]);
		expect(mocks.recordStanding).not.toHaveBeenCalled();
		mocks.defaultAccount.mockResolvedValue({
			accountRevisionDigest: "replacement",
		});
		const consent = { ...selection, expectedReview: preview.review };
		await expect(
			reviewWorkspaceStandingAccess(context(), slot, "owner-1", consent),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.recordStanding).not.toHaveBeenCalled();
		mocks.defaultAccount.mockResolvedValue(account);
		mocks.recordStanding.mockResolvedValue("grant-1");
		expect(
			await reviewWorkspaceStandingAccess(context(), slot, "owner-1", consent),
		).toMatchObject({ grantId: "grant-1" });
		expect(mocks.recordStanding).toHaveBeenCalledTimes(1);
		mocks.workspace.mockResolvedValue({
			id: slot.workspaceId,
			organizationId: slot.organizationId,
			status: "active",
			highestApprovalMode: "auto",
		});
		mocks.outputQuery.mockResolvedValue(slot);
		mocks.findStanding.mockResolvedValue({ id: "grant-1:0" });
		let providerWrites = 0;
		mocks.gateway.mockImplementation(async (_transport, _method, wire) => {
			if (!wire._meta["tedix/workspaceStandingAccess"])
				return { content: [{ type: "text", text: "entries" }] };
			const result = await call(
				resolveWorkspaceStandingAccess,
				{
					...wire._meta["tedix/workspaceStandingAccess"],
					organizationId: slot.organizationId,
					toolName: wire.name,
					args: wire.arguments,
				},
				{
					context: {
						...context(),
						organizationId: slot.organizationId,
						headers: new Headers({ "X-Service-Binding": "true" }),
					},
				},
			);
			if (!result.grantId) return refusedByGateway;
			providerWrites++;
			return { content: [{ type: "text", text: "saved" }] };
		});
		const write = { operation: "write", allowStanding: true, args: {} };
		expect(await read(write)).toMatchObject({ status: "ok" });
		expect(await read({ ...write, actor: tedi })).toMatchObject({
			status: "ok",
		});
		expect(await read({ ...write, args: { extra: true } })).toMatchObject({
			status: "refused",
		});
		mocks.findStanding.mockResolvedValue(undefined);
		expect(await read({ ...write, actor: tedi })).toMatchObject({
			status: "refused",
		});
		expect(providerWrites).toBe(2);
		// A failure without the gateway's mark may have reached the provider, so
		// chat must not be told that nothing changed.
		mocks.gateway.mockResolvedValueOnce({ isError: true });
		await expect(read(write)).rejects.toThrow("may have happened");
		mocks.gateway.mockRejectedValueOnce(new Error("Gateway timeout"));
		await expect(read(write)).rejects.toThrow("may have happened");
		// A person is present, so the uncovered change is asked of them.
		await read({ ...write, actor: tedi, sender: "user-2" });
		const asked = mocks.gateway.mock.lastCall![0].headers;
		expect(asked["X-Tedix-Acting-User"]).toBe("user-2");
		expect(asked["X-Tedix-Tedi-Id"]).toBeUndefined();
		expect(providerWrites).toBe(2);

		// Nobody present: the permission is what lets the run reach the account.
		const reading = surface({ slot, accountTarget: true });
		mocks.surface.mockResolvedValue({
			app: { ...configured.app, id: input.appId },
			tools: [tool, { ...reading.tools[0]!, toolId: "read_entries" }],
		});
		mocks.approvalTool.mockResolvedValue({
			...reading.tools[0]!,
			toolId: "read_entries",
		});
		const unattendedWrites = [
			{ ...write, actor: schedule },
			{ ...write, actor: tedi, unattended: true },
		];
		mocks.findStanding.mockResolvedValue(undefined);
		mocks.standingNames.mockResolvedValue([input.toolId]);
		mocks.findTool.mockImplementation(async (_db, { toolName }) => ({
			appId: input.appId,
			toolId: toolName,
		}));
		mocks.gateway.mockClear();
		for (const run of unattendedWrites)
			for (const call of [run, { ...run, operation: "read" }])
				expect(await read(call)).toMatchObject({
					status: "refused",
					message: expect.stringContaining("No standing permission"),
				});
		expect(mocks.gateway).not.toHaveBeenCalled();
		mocks.findStanding.mockResolvedValue({ id: "grant-1:0" });
		for (const run of unattendedWrites) {
			expect(await read(run)).toMatchObject({ status: "ok" });
			// A read only tool, not a standing write, under the same permission.
			expect(
				await read({ ...run, operation: "read", toolName: "read_entries" }),
			).toMatchObject({ status: "ok" });
		}
		expect(providerWrites).toBe(4);
		// The person who set up the schedule lost their access.
		mocks.role.mockResolvedValue("use");
		expect(await read(unattendedWrites[0])).toMatchObject({
			status: "refused",
		});
		expect(providerWrites).toBe(4);
	});
	it.each(["named", "default"])(
		"uses an explicitly reviewed %s organization account read for both chat actors",
		async (route) => {
			const slot = {
				...sharedSlot,
				resourceType: "account",
				connectionInstanceId:
					route === "default" ? null : sharedSlot.connectionInstanceId,
			};
			const configured = surface({ slot, accountTarget: true });
			const defaultProof = {
				scope: "tenant",
				organizationId: slot.organizationId,
				providerId: slot.providerId,
				accountRevisionDigest: "a".repeat(64),
			};
			mocks.defaultAccount.mockResolvedValue(defaultProof);
			mocks.outputQuery.mockResolvedValue(slot);
			mocks.surface.mockResolvedValue(configured);
			mocks.approvalTool.mockResolvedValue(configured.tools[0]);

			expect(await read({ args: {} })).toMatchObject({ status: "ok" });
			expect(await read({ args: {}, actor: tedi })).toMatchObject({
				status: "ok",
			});
			if (route === "default") {
				for (const [, , wire] of mocks.gateway.mock.calls)
					expect(wire._meta["tedix/expectedDefaultWorkspaceAccount"]).toEqual(
						defaultProof,
					);
			}
			mocks.runtimeRole.mockResolvedValue("use");
			expect(await read({ args: {}, actor: tedi })).toMatchObject({
				status: "refused",
			});
			expect(mocks.gateway).toHaveBeenCalledTimes(2);
		},
	);
	it("blocks a previously allowed read when workspace access or membership is revoked", async () => {
		expect(await read()).toMatchObject({ status: "ok" });
		const [transport, , wire] = mocks.gateway.mock.lastCall!;
		expect(transport.headers["X-Tedix-Acting-User"]).toBe("user-2");
		expect(wire._meta["tedix/expectedConnection"].connectionInstanceId).toBe(
			ownAccount.id,
		);
		// A tedi answering that person reads their account as them.
		expect(await read({ actor: tedi, sender: "user-2" })).toMatchObject({
			status: "ok",
		});
		expect(mocks.gateway.mock.lastCall![0].headers["X-Tedix-Acting-User"]).toBe(
			"user-2",
		);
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
		expect(mocks.gateway).toHaveBeenCalledTimes(2);
	});
	it("discards an agent result if the organization grant changed during the read", async () => {
		tenant();
		mocks.gateway.mockImplementationOnce(async () => {
			mocks.account.mockResolvedValue({
				...ownerAccount,
				tokenIds: ["replacement"],
			});
			return { content: [{ type: "text", text: providerResult }] };
		});
		expect(await read({ actor: tedi })).toMatchObject({
			status: "refused",
		});
		expect(mocks.settle).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ status: "failed" }),
		);
		expect(await read({ actor: tedi })).toMatchObject({ status: "ok" });
		expect(mocks.gateway).toHaveBeenCalledTimes(2);
	});

	it.each([
		{
			actor: tedi,
			createdByKind: "tedi",
			createdById: tedi.tediId,
			gatewayTediId: "tedi-1",
		},
	])(
		"allows a $actor.kind to read the organization account",
		async ({ actor, createdByKind, createdById, gatewayTediId }) => {
			tenant();
			expect(await read({ actor })).toMatchObject({ status: "ok" });
			expect(mocks.ownAccounts).not.toHaveBeenCalled();
			const headers = mocks.gateway.mock.calls[0]![0].headers;
			expect(headers).not.toHaveProperty("X-Tedix-Acting-User");
			expect(headers["X-Tedix-Tedi-Id"]).toBe(gatewayTediId);
			const { row, input: seen } = observation();
			expect(row).toMatchObject({ createdByKind, createdById });
			expect(seen).toMatchObject({ actor });
		},
	);
	it("refuses a tedi with use-only workspace access", async () => {
		tenant();
		mocks.runtimeRole.mockResolvedValue("use");
		expect(await read({ actor: tedi })).toMatchObject({ status: "refused" });
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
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

	it("consumes approval for an exact write only at gateway dispatch", async () => {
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
				// The gateway answers a failed approval check with its refusal.
			).catch(() => ({ approved: false }));
			return approval.approved
				? { content: [{ type: "text", text: "saved" }] }
				: refusedByGateway;
		});
		expect(
			await write({
				...replay,
				args: { calendarId: "calendar-1", title: "changed" },
			}),
		).toMatchObject({ status: "refused" });
		expect(mocks.consume).not.toHaveBeenCalled();
		mocks.gateway.mockRejectedValueOnce(new Error("Gateway timeout"));
		await expect(write(replay)).rejects.toThrow("may have happened");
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

	it("keeps an approval usable when the audit insert fails", async () => {
		const { decide, replay } = await pendingRead();
		using log = vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.audit.mockRejectedValueOnce(new Error("audit insert failed"));

		expect(await decide()).toEqual({ status: "approved" });
		expect(log).toHaveBeenCalledWith(
			"workspace_connection_decision_audit_failed",
			expect.objectContaining({ approvalRequestId: replay.approvalRequestId }),
		);
		expect(await read(replay)).toMatchObject({ status: "ok" });
	});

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
		{ actor: { kind: "user", id: "user-3" } },
		{ args: { ...request.args, limit: 10 } },
		{ conversationId: "other-chat" },
		{ workspaceId: "other-workspace" },
		{ resourceId: "other-resource" },
	])("refuses replay with changed request fields: %j", async (overrides) => {
		const { decide, replay } = await pendingRead();
		expect(await decide()).toEqual({ status: "approved" });
		// Return the requested resource so the replay reaches the approval check.
		if (overrides.workspaceId || overrides.resourceId)
			mocks.outputQuery.mockResolvedValue({
				...sharedSlot,
				workspaceId: overrides.workspaceId ?? sharedSlot.workspaceId,
				id: overrides.resourceId ?? sharedSlot.id,
			});
		expect(await read({ ...replay, ...overrides })).toMatchObject({
			status: "refused",
			message: expect.stringContaining("different call"),
		});
		expect(mocks.consume).not.toHaveBeenCalled();
		expect(mocks.gateway).not.toHaveBeenCalled();
	});

	it("refuses a tool disabled between resolution and the approval check", async () => {
		tenant();
		mocks.approvalTool.mockResolvedValue({
			...surface().tools[0],
			enabled: false,
		});
		expect(await read({ actor: tedi })).toMatchObject({
			status: "refused",
			message: expect.stringContaining("checked workspace connection read"),
		});
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it("refuses a read in an archived workspace", async () => {
		mocks.workspace.mockResolvedValue({ status: "archived" });
		expect(await read()).toMatchObject({ status: "refused" });
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it("refuses an ambiguous tool lookup", async () => {
		mocks.findTool.mockResolvedValue(undefined);
		expect(await read()).toMatchObject({ status: "refused" });
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it.each([
		{ connectionInstanceId: null },
		{ providerAccess: { canRead: false } },
		{ resourceType: "other" },
	])("rejects an unusable linked resource: %j", async (change) => {
		mocks.outputQuery.mockResolvedValue({ ...resource, ...change });
		expect(await read()).toMatchObject({ status: "refused" });
		expect(mocks.gateway).not.toHaveBeenCalled();
	});
	it("rejects a destructive tool even if it is marked read-only", async () => {
		const app = surface();
		Object.assign(app.tools[0]!.annotations, { destructiveHint: true });
		mocks.surface.mockResolvedValue(app);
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
	it("keeps own-access enforcement for agent organization reads", async () => {
		tenant();
		mocks.organization.mockResolvedValue({
			slug: "fictional",
			metadata: {
				connectionAccessChecks: [
					{ connectionInstanceId: "account-1", checkEachPersonsAccess: true },
				],
			},
		});
		expect(await read({ actor: tedi })).toMatchObject({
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
		{ paths: [["items", "*", "id"]], args: { items: [] } },
		{
			paths: [["items", "*", "id"]],
			args: { items: Array.from({ length: 51 }, () => ({ id: "calendar-1" })) },
		},
		{
			paths: [["items", "*", "id"]],
			args: { items: [{ id: "calendar-1" }, { id: "other" }] },
		},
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
			mocks.surface.mockResolvedValue(surface({ paths }));
			await expect(appCall({ ...input, arguments: args })).rejects.toThrow();
			expect(mocks.create).not.toHaveBeenCalled();
			expect(mocks.gateway).not.toHaveBeenCalled();
		},
	);
	it("accepts a bounded wildcard only when every element points to the linked resource", async () => {
		mocks.surface.mockResolvedValue(surface({ paths: [["items", "*", "id"]] }));
		const args = { items: [{ id: "calendar-1" }, { id: "calendar-1" }] };
		await parkAppCall({ ...input, arguments: args });
	});
});
