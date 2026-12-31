import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const MEMBER_ID = "00000000-0000-4000-8000-000000000002";
const DESCOPE_USER_ID = "descope-user";

const mocks = vi.hoisted(() => ({
	getMemberById: vi.fn(),
	getOrganizationById: vi.fn(),
	updateMemberRole: vi.fn(),
	getManagementClient: vi.fn(),
	setTenantRoles: vi.fn(),
	removeTenant: vi.fn(),
	commitMemberRemoval: vi.fn(),
	getOwnMember: vi.fn(),
	leaveOrganizationMembership: vi.fn(),
	countActiveOrganizationOwners: vi.fn(),
}));

vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByIdForOrganization: mocks.getMemberById,
	getMemberByCanonicalUserId: vi.fn(),
	getMemberByUserId: mocks.getOwnMember,
}));
vi.mock("@tedix/db/queries/organization-members", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organization-members")
	>()),
	updateMemberRole: mocks.updateMemberRole,
	leaveOrganizationMembership: mocks.leaveOrganizationMembership,
	countActiveOrganizationOwners: mocks.countActiveOrganizationOwners,
}));
vi.mock("@tedix/db/queries/member-removal", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/member-removal")
	>()),
	commitMemberRemoval: mocks.commitMemberRemoval,
	listMemberRemovalScheduleHosts: vi.fn(async () => []),
}));

vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationById: mocks.getOrganizationById,
}));

vi.mock("@tedix/auth/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/client")>()),
	getManagementClient: mocks.getManagementClient,
}));

vi.mock("../audit-helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("../audit-helpers")>()),
	emitAuditEvent: vi.fn(),
}));

import { membersContractRouter } from "./members";
import { leaveMembershipContract } from "./organizations-leave-membership";

const member = {
	id: MEMBER_ID,
	organizationId: ORG_ID,
	descopeUserId: DESCOPE_USER_ID,
	userId: "canonical-member",
	email: "member@example.com",
	name: null,
	avatarUrl: null,
	role: "member",
	customPermissions: null,
	status: "active",
	invitedAt: null,
	invitedBy: null,
	inviteAcceptedAt: null,
	lastActiveAt: null,
	createdAt: null,
	updatedAt: null,
};

function context(managementKey = "test-key"): BaseContext {
	return {
		authType: "user",
		db: {} as BaseContext["db"],
		env: {
			DESCOPE_PROJECT_ID: "test-project",
			DESCOPE_MANAGEMENT_KEY: managementKey,
			WORKSPACE_RUNTIME: { listPersonChatWorkspaces: async () => [] },
		} as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		userRole: "owner",
		url: new URL("https://api.tedix.test/rpc/members"),
		user: {
			sub: "owner-user",
			roles: ["owner"],
			permissions: ["team:manage"],
		},
	} as BaseContext;
}

const input = {
	organizationId: ORG_ID,
	memberId: MEMBER_ID,
	role: "admin" as const,
};

describe("members.updateMemberRole Descope synchronization", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getOrganizationById.mockResolvedValue({
			id: ORG_ID,
			descopeTenantId: "org_test",
		});
		mocks.getMemberById.mockResolvedValue(member);
		mocks.updateMemberRole.mockResolvedValue({ ...member, role: "admin" });
		mocks.getManagementClient.mockReturnValue({
			management: {
				user: {
					setTenantRoles: mocks.setTenantRoles,
					removeTenant: mocks.removeTenant,
				},
			},
		});
		mocks.setTenantRoles.mockResolvedValue({ ok: true });
		mocks.removeTenant.mockResolvedValue({ ok: true });
	});

	it("returns success only after Descope confirms the role", async () => {
		const result = await createRouterClient(membersContractRouter, {
			context,
		}).updateMemberRole(input);
		expect(result.data.role).toBe("admin");
		expect(mocks.setTenantRoles).toHaveBeenCalledWith(
			DESCOPE_USER_ID,
			"org_test",
			["admin"],
		);
	});

	it("refuses a losing owner demotion without synchronizing Descope", async () => {
		mocks.getMemberById.mockResolvedValue({ ...member, role: "owner" });
		mocks.updateMemberRole.mockResolvedValue(undefined);

		await expect(
			createRouterClient(membersContractRouter, { context }).updateMemberRole(
				input,
			),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Cannot demote the last owner. Assign another owner first.",
		});
		expect(mocks.updateMemberRole).toHaveBeenCalledWith(
			expect.anything(),
			ORG_ID,
			MEMBER_ID,
			"admin",
		);
		expect(mocks.setTenantRoles).not.toHaveBeenCalled();
	});

	it("reports a partial update when Descope returns ok=false", async () => {
		mocks.setTenantRoles.mockResolvedValue({
			ok: false,
			error: { errorCode: "E_TEST" },
		});
		await expect(
			createRouterClient(membersContractRouter, { context }).updateMemberRole(
				input,
			),
		).rejects.toThrow(/changed in Tedix but Descope synchronization failed/);
		expect(mocks.updateMemberRole).toHaveBeenCalledOnce();
	});

	it("reports a partial update when Descope throws", async () => {
		mocks.setTenantRoles.mockRejectedValue(new Error("provider unavailable"));
		await expect(
			createRouterClient(membersContractRouter, { context }).updateMemberRole(
				input,
			),
		).rejects.toThrow(/changed in Tedix but Descope synchronization failed/);
		expect(mocks.updateMemberRole).toHaveBeenCalledOnce();
	});

	it("keeps a committed departure inactive when provider synchronization fails", async () => {
		const client = createRouterClient(membersContractRouter, { context });
		mocks.commitMemberRemoval.mockResolvedValue(true);
		mocks.removeTenant.mockResolvedValueOnce({
			ok: false,
			error: { errorCode: "E_TEST" },
		});
		const removal = { organizationId: ORG_ID, memberId: MEMBER_ID };
		await expect(client.removeMember(removal)).resolves.toMatchObject({
			success: true,
			providerSyncPending: true,
		});
		expect(mocks.commitMemberRemoval).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ memberId: MEMBER_ID, userId: member.userId }),
		);
		expect(mocks.commitMemberRemoval.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.removeTenant.mock.invocationCallOrder[0]!,
		);
	});

	it("does not change D1 when Descope management is unavailable", async () => {
		await expect(
			createRouterClient(membersContractRouter, {
				context: () => context(""),
			}).updateMemberRole(input),
		).rejects.toThrow(/member role was not changed/);
		expect(mocks.updateMemberRole).not.toHaveBeenCalled();
	});
});

describe("organizations.leaveMembership", () => {
	function client(overrides?: Partial<BaseContext>) {
		return createRouterClient(
			{ leaveMembership: leaveMembershipContract },
			{ context: () => ({ ...context(), ...overrides }) },
		);
	}

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getOwnMember.mockResolvedValue({
			...member,
			userId: "self",
			kind: "human",
		});
		mocks.getOrganizationById.mockResolvedValue({
			type: "organization",
			descopeTenantId: "org_test",
		});
		mocks.getManagementClient.mockReturnValue({
			management: { user: { removeTenant: mocks.removeTenant } },
		});
		mocks.removeTenant.mockResolvedValue({ ok: true });
		mocks.leaveOrganizationMembership.mockResolvedValue(true);
		mocks.countActiveOrganizationOwners.mockResolvedValue(1);
	});

	it("previews without changing membership and only leaves the signed-in person's membership after confirmation", async () => {
		const api = client();
		const request = { organizationId: ORG_ID };
		await expect(
			api.leaveMembership({ ...request, confirmed: false }),
		).resolves.toEqual({ status: "ready" });
		expect(mocks.leaveOrganizationMembership).not.toHaveBeenCalled();
		expect(mocks.removeTenant).not.toHaveBeenCalled();
		await expect(
			api.leaveMembership({ ...request, confirmed: true }),
		).resolves.toEqual({ status: "left" });
		expect(mocks.getOwnMember).toHaveBeenCalledWith(
			expect.anything(),
			ORG_ID,
			"owner-user",
		);
		expect(mocks.leaveOrganizationMembership).toHaveBeenCalledWith(
			expect.anything(),
			{
				organizationId: ORG_ID,
				memberId: MEMBER_ID,
				userId: "self",
			},
		);
		expect(mocks.removeTenant).toHaveBeenCalledWith("owner-user", "org_test");
	});

	it("rejects agent sessions and explains a last-owner block without touching Descope", async () => {
		const request = { organizationId: ORG_ID, confirmed: true };
		await expect(
			client({ workspaceAgentTurnId: "agent-turn" }).leaveMembership(request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.getOwnMember).not.toHaveBeenCalled();
		mocks.getOwnMember.mockResolvedValue({
			...member,
			userId: "self",
			kind: "human",
			role: "owner",
		});
		await expect(client().leaveMembership(request)).resolves.toEqual({
			status: "last_owner",
		});
		expect(mocks.leaveOrganizationMembership).not.toHaveBeenCalled();
		expect(mocks.removeTenant).not.toHaveBeenCalled();
	});
});
