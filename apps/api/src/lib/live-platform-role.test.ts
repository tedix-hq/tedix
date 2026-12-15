import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { isPlatformPrincipal } from "@tedix/auth/types";
import type { BaseContext } from "../rpc/orpc";

const loadByUserId = vi.hoisted(() => vi.fn());
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({ management: { user: { loadByUserId } } }),
}));

const { applyLivePlatformAdminRole } = await import("./live-platform-role");

function session(sub: string, userRole: string): BaseContext {
	return {
		authType: "user",
		userRole,
		user: { sub, roles: [], permissions: [] },
		env: { DESCOPE_PROJECT_ID: "P", DESCOPE_MANAGEMENT_KEY: "K" },
	} as unknown as BaseContext;
}

describe("live platform admin role", () => {
	beforeEach(() => loadByUserId.mockReset());

	it("makes an owner whose Descope user holds platform-admin a platform principal", async () => {
		loadByUserId.mockResolvedValue({
			ok: true,
			data: { roleNames: ["platform-admin"] },
		});
		const context = session("admin-sub", "owner");
		await applyLivePlatformAdminRole(context);
		expect(isPlatformPrincipal(context)).toBe(true);
		expect(loadByUserId).toHaveBeenCalledWith("admin-sub");
	});

	it("grants nothing without the role or when the lookup fails", async () => {
		loadByUserId.mockResolvedValueOnce({ ok: true, data: { roleNames: [] } });
		const owner = session("owner-sub", "owner");
		await applyLivePlatformAdminRole(owner);
		expect(isPlatformPrincipal(owner)).toBe(false);

		loadByUserId.mockRejectedValueOnce(new Error("provider down"));
		const admin = session("failing-sub", "admin");
		await applyLivePlatformAdminRole(admin);
		expect(isPlatformPrincipal(admin)).toBe(false);
	});

	it("never looks up members", async () => {
		const member = session("member-sub", "member");
		await applyLivePlatformAdminRole(member);
		expect(loadByUserId).not.toHaveBeenCalled();
		expect(isPlatformPrincipal(member)).toBe(false);
	});
});
