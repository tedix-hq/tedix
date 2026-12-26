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
	removeMember: vi.fn(),
}));

vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByIdForOrganization: mocks.getMemberById,
}));
vi.mock("@tedix/db/queries/organization-members", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organization-members")
	>()),
	removeMember: mocks.removeMember,
	updateMemberRole: mocks.updateMemberRole,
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

const member = {
	id: MEMBER_ID,
	organizationId: ORG_ID,
	descopeUserId: DESCOPE_USER_ID,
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

	it("retains membership after provider removal fails, then deletes it on retry", async () => {
		const client = createRouterClient(membersContractRouter, { context });
		mocks.removeTenant.mockResolvedValueOnce({
			ok: false,
			error: { errorCode: "E_TEST" },
		});
		const removal = { organizationId: ORG_ID, memberId: MEMBER_ID };
		await expect(client.removeMember(removal)).rejects.toThrow("E_TEST");
		expect(mocks.removeMember).not.toHaveBeenCalled();
		await expect(client.removeMember(removal)).resolves.toMatchObject({
			success: true,
		});
		expect(mocks.removeMember).toHaveBeenCalledWith(
			expect.anything(),
			MEMBER_ID,
		);
		expect(mocks.removeTenant.mock.invocationCallOrder[1]).toBeLessThan(
			mocks.removeMember.mock.invocationCallOrder[0]!,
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
