import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { apps, appTools } from "@tedix/db/schema";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { WORKSPACE_VIEWER_HEADER } from "@tedix/auth/workspace-viewer-token";
import { userContext } from "../rpc/test-context";
import {
	admitPersonalRequest,
	resolveRequestPersonalCredential,
} from "./personal-request-authority";

const mocks = vi.hoisted(() => ({
	consumerGrants: vi.fn(),
	consent: vi.fn(),
	home: vi.fn(),
	submission: vi.fn(),
	tool: vi.fn(),
	app: vi.fn(),
	instance: vi.fn(),
	token: vi.fn(),
	defaultToken: vi.fn(),
	namedToken: vi.fn(),
	audit: vi.fn(),
	homeEvent: vi.fn(),
	tediEvent: vi.fn(),
	viewer: vi.fn(),
	workspace: vi.fn(),
	permissions: vi.fn(),
}));
vi.mock("./workspace-work-viewer", () => ({
	verifiedWorkspaceViewer: mocks.viewer,
}));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/os-workspaces/workspaces")
	>()),
	getOsWorkspace: mocks.workspace,
}));
vi.mock("@tedix/db/queries/os-collaborators/permission-graph", () => ({
	loadOsWorkspacePermissionRows: mocks.permissions,
}));
vi.mock("../rpc/routers/connections/consumer-grant-resolution", () => ({
	enforceConnectionConsumerGrants: mocks.consumerGrants,
}));
vi.mock("@tedix/db/queries/personal-request-consent", () => ({
	getPersonalRequestConsent: mocks.consent,
}));
vi.mock("@tedix/db/queries/kernel-run-reads", () => ({
	getKernelRuntimeRun: mocks.home,
}));
vi.mock("@tedix/db/queries/runtime-submissions/read-models", () => ({
	getSubmissionById: mocks.submission,
}));
vi.mock("@tedix/db/queries/tools/app-tools", () => ({
	getToolByAppAndToolIdForOrganization: mocks.tool,
}));
vi.mock("@tedix/db/queries/app-records", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/app-records")>()),
	getAppByIdForOrganization: mocks.app,
}));
vi.mock("@tedix/db/queries/connection-instances", () => ({
	getConnectionInstance: mocks.instance,
}));
vi.mock("@tedix/auth/connections", () => ({
	fetchConnectionToken: mocks.defaultToken,
}));
vi.mock("@tedix/auth/connection-token-scopes", () => ({
	fetchConnectionTokenByScopes: mocks.token,
}));
vi.mock("../rpc/routers/connections/connection-candidates", () => ({
	fetchNamedConnection: mocks.namedToken,
}));
vi.mock("../lib/descope-management", () => ({
	getDescopeManagement: () => ({ vault: true }),
}));
vi.mock("@tedix/db/queries/audit/write", () => ({
	insertAuditEvent: mocks.audit,
}));
vi.mock("@tedix/db/queries/kernel-runtime-events/writes", () => ({
	insertKernelRuntimeEventIfAbsent: mocks.homeEvent,
}));
vi.mock("@tedix/db/queries/tedi-runtime-event-writes", () => ({
	insertTediRuntimeEvent: mocks.tediEvent,
}));
const input = {
	organizationId: "org-1",
	tediId: "ceo",
	providerId: "google-gmail",
	appId: "gmail-app",
};
function context() {
	return {
		...userContext(),
		authType: "service-binding" as const,
		tediId: "ceo",
		headers: new Headers({
			"X-Tedix-Request-Run-Id": "child",
			"X-Tedix-Request-Root-Run-Id": "root",
			"X-Tedix-Request-Work-Item-Id": "work",
			"X-Tedix-Mcp-Tool-Id": "search_threads",
		}),
	};
}
const runningHome = {
	status: "running",
	conversationId: "conversation",
	delegatedTediId: "ceo",
	childRunId: "child",
	metadata: { workItemId: "work" },
};
const admission = () => ({
	organizationId: "org-1",
	runId: "root",
	conversationId: "conversation",
	createdAt: new Date().toISOString(),
});
const forbidden = { code: "FORBIDDEN" };
function consent(tediId: string | null = null) {
	return {
		actorId: "requester",
		timestamp: new Date(),
		metadata: {
			requesterUserId: "requester",
			rootRunId: "root",
			conversationId: "conversation",
			tediId,
			expiresAt: new Date(Date.now() + 899_000).toISOString(),
		},
	};
}
beforeEach(() => {
	vi.clearAllMocks();
	mocks.consumerGrants.mockResolvedValue(undefined);
	mocks.app.mockResolvedValue(undefined);
	mocks.consent.mockResolvedValue(consent());
	mocks.home.mockResolvedValue(runningHome);
	mocks.submission.mockResolvedValue({
		status: "running",
		tediId: "ceo",
		runId: "root",
	});
	mocks.tool.mockResolvedValue({
		enabled: true,
		config: { mcpToolName: "search_threads" },
	});
	mocks.token.mockResolvedValue({
		id: "token-id",
		accessToken: "private-token",
		tokenSub: "owner@example.test",
		scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
	});
	mocks.defaultToken.mockResolvedValue(null);
	mocks.instance.mockResolvedValue(undefined);
});
describe("request-bound personal reads", () => {
	it("resolves the real gateway → proxy → base path and rejects a foreign base", async () => {
		const { db, engine } = await migratedCoreFixture();
		await seedCoreOrganizations(db, "org-1", "other-org");
		await db.insert(apps).values([
			{
				id: "gmail-app",
				organizationId: "org-1",
				name: "Gateway",
				slug: "gateway",
				metadata: {
					mcpConfig: { aggregateApps: [{ appId: "proxy", slug: "mail" }] },
				},
			},
			{
				id: "proxy",
				organizationId: "org-1",
				name: "Mail",
				slug: "mail",
				sourceAppId: "base",
				metadata: {
					mcpConfig: { aggregateApps: [{ appId: "base", slug: "mail-base" }] },
				},
			},
			{ id: "base", organizationId: "org-1", name: "Base", slug: "mail-base" },
		]);
		await db.insert(appTools).values({
			id: "read-tool",
			appId: "base",
			toolId: "search_threads",
			title: "Search mail",
			toolTypeId: "external",
			enabled: true,
			config: { mcpToolName: "search_threads" },
		});
		const tools = await vi.importActual<
			typeof import("@tedix/db/queries/tools/app-tools")
		>("@tedix/db/queries/tools/app-tools");
		const records = await vi.importActual<
			typeof import("@tedix/db/queries/app-records")
		>("@tedix/db/queries/app-records");
		mocks.tool.mockImplementation(tools.getToolByAppAndToolIdForOrganization);
		mocks.app.mockImplementation(records.getAppByIdForOrganization);
		const ctx = { ...context(), db };
		ctx.headers.set("X-Tedix-Mcp-Tool-Id", "mail__search_threads");
		expect(await resolveRequestPersonalCredential(ctx, input)).toHaveProperty(
			"accessToken",
		);
		mocks.token.mockClear();
		await db.insert(appTools).values({
			id: "send-tool",
			appId: "base",
			toolId: "send_email",
			title: "Send mail",
			toolTypeId: "external",
			enabled: true,
			config: { mcpToolName: "send_email" },
		});
		for (const toolId of ["forged__search_threads", "mail__send_email"]) {
			ctx.headers.set("X-Tedix-Mcp-Tool-Id", toolId);
			await expect(
				resolveRequestPersonalCredential(ctx, input),
			).rejects.toMatchObject(forbidden);
		}
		ctx.headers.set("X-Tedix-Mcp-Tool-Id", "mail__search_threads");
		await engine.query("UPDATE apps SET organization_id = $1 WHERE id = $2", [
			"other-org",
			"base",
		]);
		await expect(
			resolveRequestPersonalCredential(ctx, input),
		).rejects.toMatchObject(forbidden);
		expect(mocks.token).not.toHaveBeenCalled();
	});
	it.each([
		undefined,
		{
			sourceAppId: "gmail-base",
			metadata: { mcpConfig: { aggregateApps: [{ appId: "different" }] } },
		},
	])(
		"does not infer an inherited tool outside an unrestricted canonical link",
		async (app) => {
			mocks.app.mockResolvedValue(app);
			mocks.tool.mockResolvedValueOnce(undefined);
			await expect(
				resolveRequestPersonalCredential(context(), input),
			).rejects.toMatchObject(forbidden);
			expect(mocks.tool).toHaveBeenCalledTimes(1);
			expect(mocks.token).not.toHaveBeenCalled();
		},
	);

	it("admits only the authenticated requester, with a fixed expiry and immutable id", async () => {
		const ctx = userContext({ userId: "canonical" });
		ctx.descopeUserId = "requester";
		const request = admission();
		await admitPersonalRequest(ctx, request);
		expect(mocks.audit).toHaveBeenCalledWith(
			ctx.db,
			expect.objectContaining({
				id: "personal-request:org-1:root",
				actorId: "requester",
				ignoreDuplicates: true,
				metadata: expect.objectContaining({
					expiresAt: new Date(
						Date.parse(request.createdAt) + 900_000,
					).toISOString(),
				}),
			}),
		);
	});
	it.each(["service-binding", "apikey"] as const)(
		"does not mint consent for %s or a scheduled acting user",
		async (authType) => {
			const ctx = { ...userContext(), authType, descopeUserId: "requester" };
			await admitPersonalRequest(ctx, admission());
			expect(mocks.audit).not.toHaveBeenCalled();
		},
	);
	it("allows a delegated read of the requester's own Gmail and audits account, tedi and tool", async () => {
		const ctx = context();
		expect(await resolveRequestPersonalCredential(ctx, input)).toHaveProperty(
			"accessToken",
			"private-token",
		);
		expect(mocks.token).toHaveBeenCalledWith(
			expect.anything(),
			"google-gmail",
			"requester",
			["https://www.googleapis.com/auth/gmail.readonly"],
		);
		expect(mocks.audit).toHaveBeenCalledWith(
			ctx.db,
			expect.objectContaining({
				action: "personal.request.read",
				actorId: "ceo",
				metadata: expect.objectContaining({
					requesterUserId: "requester",
					rootRunId: "root",
					runId: "child",
					account: "owner@example.test",
					toolId: "search_threads",
				}),
			}),
		);
		expect(mocks.homeEvent).toHaveBeenCalledWith(
			ctx.db,
			expect.objectContaining({
				runId: "root",
				payload: expect.objectContaining({
					content: expect.stringContaining("for this request"),
				}),
			}),
		);
	});
	it("refuses another member's account and never falls back to the tedi owner", async () => {
		await expect(
			resolveRequestPersonalCredential(context(), {
				...input,
				userId: "another-member",
			}),
		).rejects.toMatchObject(forbidden);
		expect(mocks.token).not.toHaveBeenCalled();
		await expect(
			resolveRequestPersonalCredential(context(), {
				...input,
				connectionInstanceId: "another-account",
			}),
		).rejects.toMatchObject(forbidden);
		expect(mocks.namedToken).not.toHaveBeenCalled();
	});
	const binding = {
		operation: "read",
		target: "account",
		resourceType: "mailbox",
	};
	it.each([
		["disabled", { enabled: false, config: { mcpToolName: "search_threads" } }],
		[
			"write",
			{
				enabled: true,
				config: { mcpToolName: "send_email", personalResourceBinding: binding },
			},
		],
		[
			"unreviewed",
			{
				enabled: true,
				config: { mcpToolName: "unknown", personalResourceBinding: binding },
			},
		],
	])("refuses a %s tool", async (_kind, tool) => {
		mocks.tool.mockResolvedValue(tool);
		await expect(
			resolveRequestPersonalCredential(context(), input),
		).rejects.toMatchObject(forbidden);
		expect(mocks.token).not.toHaveBeenCalled();
	});
	it.each<[string, (ctx: ReturnType<typeof context>) => void]>([
		[
			"expired",
			() => {
				const expired = consent();
				expired.metadata.expiresAt = new Date(Date.now() - 1).toISOString();
				mocks.consent.mockResolvedValue(expired);
			},
		],
		["canceled", () => mocks.home.mockResolvedValue({ status: "canceled" })],
		["other-tedi", (ctx) => (ctx.tediId = "other")],
		[
			"scheduled-skill",
			(ctx) => ctx.headers.set("X-Tedix-Skill-Run-Id", "scheduled"),
		],
	])("refuses %s request authority", async (_kind, arrange) => {
		const ctx = context();
		arrange(ctx);
		await expect(
			resolveRequestPersonalCredential(ctx, input),
		).rejects.toMatchObject(forbidden);
		expect(mocks.token).not.toHaveBeenCalled();
	});
	it("accepts only an actually dispatched plan child", async () => {
		const assignment = {
			ownerTediId: "ceo",
			childRunId: "child",
			workItemId: "work",
			status: "running",
			dispatchedAt: new Date().toISOString(),
		};
		mocks.home.mockResolvedValue({
			status: "running",
			conversationId: "conversation",
			metadata: { homePlan: { assignments: [assignment] } },
		});
		expect(
			await resolveRequestPersonalCredential(context(), input),
		).toHaveProperty("accessToken");
		mocks.home.mockResolvedValue({
			status: "running",
			metadata: {
				homePlan: { assignments: [{ ...assignment, dispatchedAt: null }] },
			},
		});
		await expect(
			resolveRequestPersonalCredential(context(), input),
		).rejects.toMatchObject(forbidden);
	});
	it("allows a direct tedi request only while that same run is active", async () => {
		mocks.consent.mockResolvedValue(consent("ceo"));
		const ctx = context();
		ctx.headers.set("X-Tedix-Request-Run-Id", "root");
		expect(await resolveRequestPersonalCredential(ctx, input)).toHaveProperty(
			"accessToken",
		);
		expect(mocks.tediEvent).toHaveBeenCalled();
		mocks.submission.mockResolvedValue({
			status: "settled",
			tediId: "ceo",
			runId: "root",
		});
		await expect(
			resolveRequestPersonalCredential(ctx, input),
		).rejects.toMatchObject(forbidden);
	});
	it("rechecks cancellation after the vault resolves", async () => {
		mocks.home
			.mockResolvedValueOnce(runningHome)
			.mockResolvedValueOnce({ status: "canceled" });
		await expect(
			resolveRequestPersonalCredential(context(), input),
		).rejects.toMatchObject(forbidden);
		expect(mocks.audit).not.toHaveBeenCalled();
	});
	it("refuses to rebind an admitted request to another person", async () => {
		mocks.consent.mockResolvedValue({ ...consent(), actorId: "another-human" });
		await expect(
			admitPersonalRequest(userContext(), admission()),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
	it("checks scope coverage on the requester's exact named account", async () => {
		mocks.instance.mockResolvedValue({
			tokenSub: "owner@example.test",
			label: "Personal calendar",
		});
		mocks.namedToken.mockResolvedValue({
			id: "calendar-token",
			accessToken: "private-token",
			scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
		});
		mocks.tool.mockResolvedValue({
			enabled: true,
			config: { mcpToolName: "list_events" },
		});
		const selection = {
			...input,
			providerId: "google-calendar",
			connectionInstanceId: "own-calendar",
		};
		expect(
			await resolveRequestPersonalCredential(context(), selection),
		).toHaveProperty("accessToken");
		mocks.namedToken.mockResolvedValue({
			accessToken: "private-token",
			scopes: [],
		});
		await expect(
			resolveRequestPersonalCredential(context(), selection),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	it("fails closed when audit persistence fails", async () => {
		mocks.audit.mockRejectedValueOnce(new Error("audit unavailable"));
		await expect(
			resolveRequestPersonalCredential(context(), input),
		).rejects.toThrow("audit unavailable");
	});
	it("refuses a personal consumer without a grant before any vault lookup", async () => {
		mocks.consumerGrants.mockRejectedValueOnce(new Error("Not granted"));
		await expect(
			resolveRequestPersonalCredential(context(), input),
		).rejects.toThrow("Not granted");
		expect(mocks.token).not.toHaveBeenCalled();
		expect(mocks.defaultToken).not.toHaveBeenCalled();
	});
});

describe("a message sent in a workspace chat", () => {
	const own = { status: "active", visibility: "private", ownerUserId: "ana" };
	const nobodyElse = { edges: [{ targetUserId: "ceo" }], links: [] };
	const sharedWithBen = { edges: [{ targetUserId: "ben" }], links: [] };
	const chat = () => {
		const ctx = context();
		ctx.headers = new Headers({
			[WORKSPACE_VIEWER_HEADER]: "signed",
			"X-Tedix-Mcp-Tool-Id": "search_threads",
		});
		return ctx;
	};
	beforeEach(() => {
		mocks.viewer.mockResolvedValue({
			viewer: {
				viewerSubject: "ana",
				workspaceId: "ws",
				conversationId: "chat",
			},
			member: { status: "active" },
		});
		mocks.workspace.mockResolvedValue(own);
		mocks.permissions.mockResolvedValue(nobodyElse);
	});

	it("reads a Gmail attachment only at the fixed mailbox endpoint", async () => {
		const ctx = chat();
		ctx.headers.set("X-Tedix-Mcp-Tool-Id", "get_attachment");
		const config = {
			transport: "external",
			method: "GET",
			baseUrl: "https://gmail.googleapis.com",
			endpoint:
				"gmail/v1/users/me/messages/{messageId}/attachments/{attachmentId}",
			paramMap: { messageId: "messageId", attachmentId: "attachmentId" },
			auth: {
				type: "connection",
				connectionId: "google-gmail",
				scope: "user",
				credentialScope: "user",
				scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
			},
			connectionReadOnly: true,
		};
		mocks.tool.mockResolvedValueOnce({
			enabled: true,
			config: {
				...config,
				baseUrl: "https://other.example",
				mcpToolName: "get_message",
			},
		});
		await expect(resolveRequestPersonalCredential(ctx, input)).rejects.toThrow(
			"not a reviewed",
		);
		expect(mocks.token).not.toHaveBeenCalled();
		mocks.tool.mockResolvedValueOnce({ enabled: true, config });
		expect(await resolveRequestPersonalCredential(ctx, input)).toHaveProperty(
			"accessToken",
			"private-token",
		);
	});

	it("reads the sender's own account and audits it with the chat", async () => {
		expect(
			await resolveRequestPersonalCredential(chat(), input),
		).toHaveProperty("accessToken", "private-token");
		expect(mocks.token.mock.calls[0]?.[2]).toBe("ana");
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "personal.request.read",
				metadata: expect.objectContaining({
					requesterUserId: "ana",
					workspaceId: "ws",
					conversationId: "chat",
				}),
			}),
		);
	});

	it.each<[string, (ctx: ReturnType<typeof context>) => void]>([
		["an unverified sender", () => mocks.viewer.mockResolvedValue(undefined)],
		["another tedi", (ctx) => (ctx.tediId = "other")],
		["a skill run", (ctx) => ctx.headers.set("X-Tedix-Skill-Run-Id", "run")],
		[
			"a workspace shared with someone",
			() => mocks.permissions.mockResolvedValue(sharedWithBen),
		],
		[
			"an open share link",
			() =>
				mocks.permissions.mockResolvedValue({
					edges: [],
					links: [{ revokedAt: null }],
				}),
		],
		[
			"someone else's workspace",
			() => mocks.workspace.mockResolvedValue({ ...own, ownerUserId: "ben" }),
		],
	])("gives no personal account to %s", async (_case, arrange) => {
		const ctx = chat();
		arrange(ctx);
		expect(await resolveRequestPersonalCredential(ctx, input)).toBeNull();
		expect(mocks.token).not.toHaveBeenCalled();
	});

	it("refuses a send tool and a workspace shared during the lookup", async () => {
		mocks.tool.mockResolvedValueOnce({
			enabled: true,
			config: { mcpToolName: "send_email" },
		});
		await expect(
			resolveRequestPersonalCredential(chat(), input),
		).rejects.toMatchObject(forbidden);
		mocks.permissions
			.mockResolvedValueOnce(nobodyElse)
			.mockResolvedValueOnce(sharedWithBen);
		await expect(
			resolveRequestPersonalCredential(chat(), input),
		).rejects.toMatchObject(forbidden);
		expect(mocks.audit).not.toHaveBeenCalled();
	});
});
