import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const ORG = "00000000-0000-4000-8000-000000000001";
const MEMBER = "00000000-0000-4000-8000-000000000002";
const TENANT = "test-tenant";
const mocks = vi.hoisted(() => ({
	members: vi.fn(),
	org: vi.fn(),
	management: vi.fn(),
	search: vi.fn(),
	load: vi.fn(),
	loadByUserId: vi.fn(),
	setTenantRoles: vi.fn(),
	addTenant: vi.fn(),
	removeTenant: vi.fn(),
	audit: vi.fn(),
}));
vi.mock("@tedix/db/queries/member-memberships", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/member-memberships")>()),
	getMembersByOrganization: mocks.members,
}));
vi.mock("@tedix/db/queries/organizations/records", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationById: mocks.org,
}));
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: mocks.management,
}));
vi.mock("../audit-helpers", async (original) => ({
	...(await original<typeof import("../audit-helpers")>()),
	emitAuditEvent: mocks.audit,
}));
import { membersContractRouter } from "./members";

const member = {
	id: MEMBER,
	organizationId: ORG,
	descopeUserId: "user-one",
	email: "one@example.com",
	role: "member",
	status: "active",
};
const provider = (
	userId = "user-one",
	email = "one@example.com",
	roles = ["member"],
) => ({
	userId,
	email,
	userTenants: [{ tenantId: TENANT, roleNames: roles }],
});
function context(over: Partial<BaseContext> = {}): BaseContext {
	return {
		authType: "user",
		db: {} as BaseContext["db"],
		env: {
			DESCOPE_PROJECT_ID: "test",
			DESCOPE_MANAGEMENT_KEY: "test",
		} as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG,
		userRole: "owner",
		url: new URL("https://api.tedix.test/rpc/members"),
		user: { sub: "owner", roles: ["owner"], permissions: ["team:manage"] },
		...over,
	} as BaseContext;
}
const client = (over: Partial<BaseContext> = {}) =>
	createRouterClient(membersContractRouter, { context: () => context(over) });
const organization = { organizationId: ORG };
const repair = {
	...organization,
	action: "restore_descope" as const,
	targetId: MEMBER,
	reason: "Repair failed invitation sync",
	confirm: true as const,
};
const removal = {
	...repair,
	action: "remove_descope",
	targetId: "user-one",
} as const;
const invitation = {
	...member,
	status: "invited",
	descopeUserId: "pending:one",
};
const otherTenant = { tenantId: "other", roleNames: ["owner"] };

function inventory(
	...users: Array<
		ReturnType<typeof provider> & {
			customAttributes?: { entityType: string };
		}
	>
) {
	mocks.search.mockResolvedValue({ ok: true, data: { users } });
}

async function divergences() {
	return (await client().getMembershipReconciliation(organization)).divergences;
}

describe("membership reconciliation", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.org.mockResolvedValue({ id: ORG, descopeTenantId: TENANT });
		mocks.members.mockResolvedValue([member]);
		inventory();
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: { ...provider(), userTenants: [] },
		});
		mocks.setTenantRoles.mockResolvedValue({ ok: true });
		mocks.addTenant.mockResolvedValue({ ok: true });
		mocks.removeTenant.mockResolvedValue({ ok: true });
		mocks.audit.mockResolvedValue(undefined);
		mocks.management.mockReturnValue({
			management: {
				user: {
					search: mocks.search,
					load: mocks.load,
					loadByUserId: mocks.loadByUserId,
					setTenantRoles: mocks.setTenantRoles,
					addTenant: mocks.addTenant,
					removeTenant: mocks.removeTenant,
				},
			},
		});
	});

	it("surfaces ambiguous invitation identities without offering a destructive repair", async () => {
		mocks.members.mockResolvedValue([invitation]);
		inventory(provider(), provider("duplicate"));
		expect(await divergences()).toEqual([
			expect.objectContaining({ kind: "identity_conflict", memberId: MEMBER }),
		]);
		await expect(
			client().repairMembership({ ...removal, targetId: "duplicate" }),
		).rejects.toThrow(/no longer exists/);
		expect(mocks.removeTenant).not.toHaveBeenCalled();
	});

	it("audits a partial restore and verifies the role repair on retry", async () => {
		let tenants: Array<{ tenantId: string; roleNames: string[] }> = [];
		mocks.search.mockImplementation(async () => ({
			ok: true,
			data: {
				users: tenants.length ? [{ ...provider(), userTenants: tenants }] : [],
			},
		}));
		mocks.loadByUserId.mockImplementation(async () => ({
			ok: true,
			data: { ...provider(), userTenants: tenants },
		}));
		mocks.addTenant.mockImplementation(async () => {
			tenants = [{ tenantId: TENANT, roleNames: [] }];
			return { ok: true };
		});
		mocks.setTenantRoles
			.mockResolvedValueOnce({ ok: false, error: { errorCode: "TEMPORARY" } })
			.mockImplementation(
				async (_userId, tenantId: string, roleNames: string[]) => {
					tenants = [{ tenantId, roleNames }];
					return { ok: true };
				},
			);
		await expect(client().repairMembership(repair)).rejects.toThrow(
			/user\.setTenantRoles/,
		);
		expect(await divergences()).toEqual([
			expect.objectContaining({ kind: "role_mismatch", memberId: MEMBER }),
		]);
		const result = await client().repairMembership(repair);
		expect(result.verified).toBe(true);
		expect(mocks.addTenant).toHaveBeenCalledExactlyOnceWith("user-one", TENANT);
		expect(mocks.audit.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.addTenant.mock.invocationCallOrder[0],
		);
		expect(mocks.audit.mock.calls.map((call) => call[1].action)).toEqual([
			"member.reconciliation.requested",
			"member.reconciliation.failed",
			"member.reconciliation.requested",
			"member.reconciliation.verified",
		]);
		expect(mocks.audit.mock.lastCall?.[1]).toMatchObject({
			organizationId: ORG,
			actorId: "owner",
			metadata: {
				repairId: result.repairId,
				reason: repair.reason,
				descopeUserId: "user-one",
			},
		});
	});

	it("reports deactivated memberships without treating agents or other tenants as drift", async () => {
		mocks.members.mockResolvedValue([{ ...member, status: "deactivated" }]);
		inventory(
			provider(),
			{ ...provider("agent"), customAttributes: { entityType: "tedi" } },
			{ ...provider("foreign"), userTenants: [otherTenant] },
		);
		expect(await divergences()).toEqual([
			expect.objectContaining({ kind: "inactive_d1", memberId: MEMBER }),
		]);
		expect(mocks.removeTenant).not.toHaveBeenCalled();
		expect(mocks.audit).not.toHaveBeenCalled();
	});

	it("matches invited emails but never substitutes email for a resolved subject", async () => {
		mocks.members.mockResolvedValue([invitation]);
		inventory(provider("other", " ONE@example.com "));
		expect(await divergences()).toEqual([]);
		mocks.members.mockResolvedValue([member]);
		expect((await divergences()).map((item) => item.kind).sort()).toEqual([
			"missing_d1",
			"missing_descope",
		]);
	});

	it("does not repair from an absent or incomplete provider inventory", async () => {
		mocks.search.mockResolvedValue({ ok: true });
		await expect(client().repairMembership(repair)).rejects.toThrow(
			/inventory unavailable/,
		);
		mocks.search.mockResolvedValue({ ok: true, data: { users: [], total: 1 } });
		await expect(client().repairMembership(repair)).rejects.toThrow(
			/inventory is incomplete/,
		);
		expect(mocks.addTenant).not.toHaveBeenCalled();
	});

	it("repairs a pending invitation using the existing provider identity", async () => {
		mocks.members.mockResolvedValue([invitation]);
		mocks.load.mockResolvedValue({
			ok: true,
			data: { ...provider(), userTenants: [] },
		});
		mocks.loadByUserId.mockResolvedValue({ ok: true, data: provider() });
		await expect(client().repairMembership(repair)).resolves.toMatchObject({
			verified: true,
		});
		expect(mocks.load).toHaveBeenCalledWith(member.email);
	});

	it("removes a Descope-only association and leaves other tenants intact", async () => {
		mocks.members.mockResolvedValue([]);
		const user = provider();
		user.userTenants.push(otherTenant);
		inventory(user);
		mocks.loadByUserId.mockResolvedValue({ ok: true, data: user });
		mocks.removeTenant.mockImplementation(async (userId, tenantId) => {
			expect(userId).toBe(user.userId);
			user.userTenants = user.userTenants.filter(
				(tenant) => tenant.tenantId !== tenantId,
			);
			return { ok: true };
		});
		await expect(client().repairMembership(removal)).resolves.toMatchObject({
			verified: true,
		});
		expect(user.userTenants).toEqual([otherTenant]);
	});

	it("prevents external mutation if intent auditing fails", async () => {
		mocks.audit.mockRejectedValue(new Error("audit unavailable"));
		await expect(client().repairMembership(repair)).rejects.toThrow(
			/audit unavailable/,
		);
		expect(mocks.addTenant).not.toHaveBeenCalled();
	});

	it("audits failure when the provider acknowledges the repair but readback disagrees", async () => {
		await expect(client().repairMembership(repair)).rejects.toThrow(
			/Repair not confirmed/,
		);
		expect(mocks.audit.mock.calls.map((call) => call[1].action)).toEqual([
			"member.reconciliation.requested",
			"member.reconciliation.failed",
		]);
	});

	it("rejects stale repairs and requires explicit confirmation and reason", async () => {
		inventory(provider());
		await expect(client().repairMembership(repair)).rejects.toThrow(
			/no longer exists/,
		);
		inventory();
		await expect(
			client().repairMembership({ ...repair, confirm: false as true }),
		).rejects.toThrow();
		await expect(
			client().repairMembership({ ...repair, reason: " " }),
		).rejects.toThrow();
		expect(mocks.setTenantRoles).not.toHaveBeenCalled();
	});

	it("enforces tenant boundary, admin role, machine scope and target hierarchy", async () => {
		await expect(
			client({ organizationId: "other" }).repairMembership(repair),
		).rejects.toThrow(/access denied/);
		await expect(
			client({ userRole: "member" }).getMembershipReconciliation(organization),
		).rejects.toThrow(/Insufficient permissions|Only admins/);
		await expect(
			client({
				authType: "apikey",
				apiKey: { id: "key", scopes: ["team:read"] } as BaseContext["apiKey"],
			}).repairMembership(repair),
		).rejects.toThrow();
		mocks.members.mockResolvedValue([{ ...member, role: "owner" }]);
		await expect(
			client({ userRole: "admin" }).repairMembership(repair),
		).rejects.toThrow(/outranks/);
		expect(mocks.setTenantRoles).not.toHaveBeenCalled();
	});

	it.each([
		["owner", /outranks/],
		["custom-platform-role", /unrecognized role/],
	])(
		"refuses to remove a provider association with role %s",
		async (role, error) => {
			mocks.members.mockResolvedValue([]);
			inventory(provider("user-one", member.email, [role]));
			await expect(
				client({ userRole: "admin" }).repairMembership(removal),
			).rejects.toThrow(error);
			expect(mocks.removeTenant).not.toHaveBeenCalled();
		},
	);

	it("reports absent tenant configuration and management credentials", async () => {
		await expect(
			client({ env: {} as CloudflareEnv }).getMembershipReconciliation(
				organization,
			),
		).rejects.toThrow(/management key/);
		mocks.org.mockResolvedValue({ id: ORG });
		await expect(
			client().getMembershipReconciliation(organization),
		).rejects.toThrow(/no Descope tenant/);
	});
});
