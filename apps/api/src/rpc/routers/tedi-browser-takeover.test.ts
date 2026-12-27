import { createRouterClient, ORPCError } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { canManageBrowserEgress } from "@tedix/api-contract/schemas/tedi-browser-policy";
import { ToolPolicySchema } from "@tedix/api-contract/schemas/tedi-config";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	resolve: vi.fn(),
	create: vi.fn(),
	getTedi: vi.fn(),
	status: vi.fn(),
	login: vi.fn(),
	audit: vi.fn(),
	update: vi.fn(),
	access: vi.fn(),
}));
vi.mock("../../services/workspace-collaborator-access", async (original) => ({
	...(await original<
		typeof import("../../services/workspace-collaborator-access")
	>()),
	requireWorkspaceCollaboratorAccess: mocks.access,
}));
vi.mock("@tedix/db/queries/approval-reads", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/approval-reads")>()),
	getApprovalRequestById: mocks.get,
}));
vi.mock("@tedix/db/queries/approvals/resolve", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/approvals/resolve")>()),
	resolveApprovalRequest: mocks.resolve,
}));
vi.mock("@tedix/db/queries/approvals/create", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/approvals/create")>()),
	createApprovalRequest: mocks.create,
}));
vi.mock("@tedix/db/queries/tedi-reads", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediByIdForOrganization: mocks.getTedi,
	getTediById: mocks.getTedi,
}));
vi.mock("@tedix/db/queries/tedis", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/tedis")>()),
	updateTedi: mocks.update,
}));
vi.mock("@tedix/db/queries/audit/write", () => ({
	insertAuditEvent: mocks.audit,
}));
vi.mock("@tedix/provisioning", async (original) => ({
	...(await original<typeof import("@tedix/provisioning")>()),
	getBrowserTakeoverStatus: mocks.status,
	browserLoginSession: mocks.login,
}));
import { tediApprovalsContractRouter } from "./tedi-approvals";
import { updateTediProcedure } from "./tedis/update";

const id = "00000000-0000-4000-8000-000000000001";
const orgId = "00000000-0000-4000-8000-000000000002";
const tediId = "00000000-0000-4000-8000-000000000003";
const payload = {
	kind: "browser_live_view_takeover",
	sessionId: "browser-1",
	sessionKey: "console-task",
};
const row = {
	id,
	orgId,
	tediId,
	actionType: "browser.live_view_takeover",
	payload,
	status: "pending",
	createdAt: "2026-10-01T00:00:00Z",
	expiresAt: "2099-10-01T00:00:00Z",
	resolvedAt: null,
	resolvedBy: null,
	resolution: null,
	workflowId: null,
};
function context(
	authType: "apikey" | "service-binding" = "apikey",
): BaseContext {
	return {
		authType,
		organizationId: orgId,
		db: {},
		headers: new Headers(
			authType === "service-binding" ? { "X-Service-Binding": "true" } : {},
		),
		apiKey: { scopes: ["*"] },
		env: {
			ENVIRONMENT: "test",
			TEDI_SERVICE: { fetch: vi.fn() },
			APPROVAL_WORKFLOW: { create: vi.fn() },
		},
		url: new URL("https://api.example.test/rpc"),
		rateLimiter: { limit: vi.fn(async () => ({ success: true })) },
	} as unknown as BaseContext;
}
beforeEach(() => {
	vi.clearAllMocks();
	mocks.get.mockResolvedValue(row);
	mocks.getTedi.mockResolvedValue({
		id: tediId,
		organizationId: orgId,
		slug: "example-worker",
		toolPolicy: null,
	});
	mocks.create.mockImplementation(async (_db, input) => ({ ...row, ...input }));
	mocks.resolve.mockResolvedValue({ ...row, status: "cancelled" });
	mocks.status.mockResolvedValue({
		status: "pending",
		sameSession: true,
		targets: [
			{ targetId: "tab-1", url: "https://live.browser.run/ui/view?fresh=1" },
		],
	});
});
describe("fresh takeover links", () => {
	it("asks the owning runtime for a fresh link on each authorized request", async () => {
		const client = createRouterClient(tediApprovalsContractRouter, {
			context: context(),
		});
		await expect(
			client.getBrowserTakeoverStatus({ id }),
		).resolves.toMatchObject({ sameSession: true });
		await client.getBrowserTakeoverStatus({ id });
		expect(mocks.status).toHaveBeenCalledTimes(2);
		expect(mocks.getTedi).toHaveBeenCalledWith(
			expect.anything(),
			tediId,
			orgId,
		);
	});
	it("reads a workspace chat's handoff where the chat ran, for people who may open that workspace", async () => {
		mocks.get.mockResolvedValue({
			...row,
			payload: {
				...payload,
				workspaceBrowserKey: "chat-key",
				workspaceId: "workspace-1",
			},
		});
		mocks.getTedi.mockResolvedValue({
			id: tediId,
			organizationId: orgId,
			slug: "example-worker",
			isolateAgentId: "example-object",
		});
		const readBrowserTakeover = vi.fn(async () => ({
			status: "pending",
			sameSession: true,
			targets: [
				{ targetId: "tab-1", url: "https://live.browser.run/ui/view?fresh=1" },
			],
		}));
		const scoped = context();
		Object.assign(scoped.env, { WORKSPACE_RUNTIME: { readBrowserTakeover } });
		const client = createRouterClient(tediApprovalsContractRouter, {
			context: scoped,
		});
		mocks.access.mockRejectedValueOnce(new ORPCError("FORBIDDEN"));
		await expect(client.getBrowserTakeoverStatus({ id })).rejects.toMatchObject(
			{ code: "NOT_FOUND" },
		);
		mocks.access.mockResolvedValueOnce({
			workspace: { id: "workspace-1", organizationId: "another-org" },
		});
		await expect(client.getBrowserTakeoverStatus({ id })).rejects.toMatchObject(
			{ code: "NOT_FOUND" },
		);
		expect(readBrowserTakeover).not.toHaveBeenCalled();

		mocks.access.mockResolvedValue({
			workspace: { id: "workspace-1", organizationId: orgId },
		});
		await expect(
			client.getBrowserTakeoverStatus({ id }),
		).resolves.toMatchObject({ sameSession: true });
		expect(mocks.access).toHaveBeenLastCalledWith(
			expect.anything(),
			"workspace-1",
			"app.chat",
		);
		expect(readBrowserTakeover).toHaveBeenCalledWith("example-object", {
			tediId,
			organizationId: orgId,
			approvalRequestId: id,
		});
		expect(mocks.status).not.toHaveBeenCalled();
	});
	it("does not touch the runtime for a cross-org request", async () => {
		mocks.get.mockResolvedValue({ ...row, orgId: "another-org" });
		await expect(
			createRouterClient(tediApprovalsContractRouter, {
				context: context(),
			}).getBrowserTakeoverStatus({ id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.status).not.toHaveBeenCalled();
	});
	it("rejects a runtime URL outside Cloudflare Live View", async () => {
		mocks.status.mockResolvedValue({
			status: "pending",
			sameSession: true,
			targets: [{ targetId: "tab-1", url: "https://attacker.example/" }],
		});
		await expect(
			createRouterClient(tediApprovalsContractRouter, {
				context: context(),
			}).getBrowserTakeoverStatus({ id }),
		).rejects.toThrow();
	});
});
describe("browser sign-in kept after a takeover", () => {
	const login = {
		approvalRequestId: id,
		tediId,
		orgId,
		principal: "user-approver",
		reason: "login",
		siteHosts: ["app.example.com"],
		approvedAt: "2026-10-27T09:00:00.000Z",
		expiresAt: "2026-10-27T17:00:00.000Z",
	};
	it("ends the session in the runtime and audits the operator", async () => {
		mocks.login.mockResolvedValue({ ended: login });
		await expect(
			createRouterClient(tediApprovalsContractRouter, {
				context: context(),
			}).endBrowserLoginSession({ tediId }),
		).resolves.toEqual({ ended: login });
		expect(mocks.login).toHaveBeenCalledWith(expect.anything(), "end");
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: orgId,
				action: "tedi.browser_login.end",
				resourceId: tediId,
				metadata: expect.objectContaining({
					principal: "user-approver",
					siteHosts: ["app.example.com"],
				}),
			}),
		);
	});
	it("never reports another tedi's or organization's sign-in", async () => {
		for (const other of [
			{ ...login, tediId: "another-tedi" },
			{ ...login, orgId: "another-org" },
		]) {
			mocks.login.mockResolvedValue({ login: other });
			await expect(
				createRouterClient(tediApprovalsContractRouter, {
					context: context(),
				}).getBrowserLoginSession({ tediId }),
			).resolves.toEqual({ login: null });
		}
	});
	it("does not reach a tedi outside the caller's organization", async () => {
		mocks.getTedi.mockResolvedValue(null);
		await expect(
			createRouterClient(tediApprovalsContractRouter, {
				context: context(),
			}).endBrowserLoginSession({ tediId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.login).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();
	});
});
describe("replace a stale takeover", () => {
	const input = {
		orgId,
		tediId,
		actionType: row.actionType,
		description: "Complete the human sign-in step",
		payload,
		replacesApprovalRequestId: id,
		ttlHours: 1,
	};
	it("cancels the prior pending request before creating the fresh gate", async () => {
		await createRouterClient(tediApprovalsContractRouter, {
			context: context("service-binding"),
		}).create(input);
		expect(mocks.resolve).toHaveBeenCalledWith(
			expect.anything(),
			id,
			expect.objectContaining({ status: "cancelled" }),
		);
		expect(mocks.create).toHaveBeenCalledOnce();
		expect(mocks.resolve.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.create.mock.invocationCallOrder[0]!,
		);
	});
	it("replaces an expired gate without trying to resolve it again", async () => {
		mocks.get.mockResolvedValue({ ...row, status: "expired" });
		await createRouterClient(tediApprovalsContractRouter, {
			context: context("service-binding"),
		}).create(input);
		expect(mocks.resolve).not.toHaveBeenCalled();
		expect(mocks.create).toHaveBeenCalledOnce();
	});
	it("rejects another session and concurrent resolution", async () => {
		const client = createRouterClient(tediApprovalsContractRouter, {
			context: context("service-binding"),
		});
		await expect(
			client.create({
				...input,
				payload: { ...payload, sessionId: "browser-2" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		mocks.resolve.mockResolvedValue(undefined);
		await expect(client.create(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.create).not.toHaveBeenCalled();
	});
});
describe("browser egress authority", () => {
	it("admits only human organization admins", () => {
		expect(canManageBrowserEgress("user", "owner")).toBe(true);
		expect(canManageBrowserEgress("user", "admin")).toBe(true);
		expect(canManageBrowserEgress("user", "viewer")).toBe(false);
		expect(canManageBrowserEgress("user")).toBe(false);
		for (const authType of [
			"tedi",
			"m2m",
			"apikey",
			"service-binding",
			undefined,
		]) {
			expect(canManageBrowserEgress(authType, "owner")).toBe(false);
			expect(canManageBrowserEgress(authType, "admin")).toBe(false);
		}
	});
	it.each(["apikey", "user"] as const)(
		"refuses an actual non-admin %s egress update before persistence",
		async (authType) => {
			const actor = context();
			if (authType === "user") {
				actor.authType = "user";
				actor.user = { sub: "example-member" };
				actor.userRole = "member";
				actor.userPermissionOverrides = ["tedis:update", "apps:update"];
			}
			const client = createRouterClient(
				{ update: updateTediProcedure },
				{ context: actor },
			);
			await expect(
				client.update({
					tediId,
					toolPolicy: ToolPolicySchema.parse({
						browserEgress: { presets: ["tedix-console-sign-in"] },
					}),
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mocks.getTedi).toHaveBeenCalled();
			expect(mocks.update).not.toHaveBeenCalled();
		},
	);
});
