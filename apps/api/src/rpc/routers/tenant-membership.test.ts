import { createRouterClient } from "@orpc/server";
import { getManagementClient } from "@tedix/auth/client";
import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { tenantMembershipContractRouter } from "./tenant-membership";

vi.mock("@tedix/auth/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/client")>()),
	getManagementClient: vi.fn(),
}));

const input = {
	loginId: "member@example.test",
	descopeTenantId: "org_test",
};

function client(managementKey?: string) {
	const context = {
		authType: "user",
		db: {} as BaseContext["db"],
		env: {
			DB: {},
			DESCOPE_PROJECT_ID: "test-project",
			DESCOPE_MANAGEMENT_KEY: managementKey,
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
		} as CloudflareEnv,
		headers: new Headers(),
		url: new URL("https://api.tedix.test/rpc/tenantMembership"),
		user: { sub: "admin-user", roles: ["platform-admin"] },
	} satisfies BaseContext;
	return createRouterClient(tenantMembershipContractRouter, { context });
}

it("returns BAD_GATEWAY when Descope refuses to remove the tenant membership", async () => {
	const message = "Descope tenant removal failed";
	const removeTenant = vi.fn().mockResolvedValue({
		ok: false,
		error: { errorMessage: message },
	});
	vi.mocked(getManagementClient).mockReturnValueOnce({
		management: {
			user: {
				load: vi.fn().mockResolvedValue({
					ok: true,
					data: { userId: "descope-user", loginIds: [input.loginId] },
				}),
				removeTenant,
			},
		},
	} as unknown as ReturnType<typeof getManagementClient>);

	await expect(client("test-key").remove(input)).rejects.toMatchObject({
		code: "BAD_GATEWAY",
		message,
	});
	expect(removeTenant).toHaveBeenCalledWith(
		input.loginId,
		input.descopeTenantId,
	);
});

it("returns INTERNAL_SERVER_ERROR when the Descope management key is missing", async () => {
	await expect(client().remove(input)).rejects.toMatchObject({
		code: "INTERNAL_SERVER_ERROR",
		message: expect.stringContaining("DESCOPE_MANAGEMENT_KEY not configured"),
	});
});
