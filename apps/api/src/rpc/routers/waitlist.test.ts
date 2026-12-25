import { createRouterClient } from "@orpc/server";
import { expect, it, vi } from "vite-plus/test";
import { userContext } from "../test-context";
import { waitlistContractRouter } from "./waitlist";

const descopeFailure = {
	ok: false,
	error: { errorMessage: "Descope is unavailable" },
};

vi.mock("@tedix/auth/client", async (original) => ({
	...(await original<typeof import("@tedix/auth/client")>()),
	getManagementClient: () => ({
		management: {
			user: {
				search: async () => descopeFailure,
				load: async (loginId: string) => ({
					ok: true,
					data: { userId: "user-1", loginIds: [loginId] },
				}),
				updateCustomAttribute: async () => descopeFailure,
			},
		},
	}),
}));

function waitlistClient(managementKey?: string) {
	const context = userContext({
		organizationId: null,
		roles: ["platform-admin"],
	});
	return createRouterClient(waitlistContractRouter, {
		context: {
			...context,
			env: {
				...context.env,
				TEDIX_FLEET_AUTHORITY_MODE: "co-located",
				CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
				DB: {} as D1Database,
				DESCOPE_MANAGEMENT_KEY: managementKey,
			},
		},
	});
}

it("returns BAD_GATEWAY when Descope waitlist search fails", async () => {
	await expect(waitlistClient("test-key").list({})).rejects.toMatchObject({
		code: "BAD_GATEWAY",
		message: descopeFailure.error.errorMessage,
	});
});

it("returns BAD_GATEWAY when Descope rejects a waitlist status update", async () => {
	await expect(
		waitlistClient("test-key").updateWaitlistStatus({
			loginId: "user@example.test",
			status: "approved",
		}),
	).rejects.toMatchObject({
		code: "BAD_GATEWAY",
		message: descopeFailure.error.errorMessage,
	});
});

it("returns INTERNAL_SERVER_ERROR when the Descope key is missing", async () => {
	await expect(waitlistClient().list({})).rejects.toMatchObject({
		code: "INTERNAL_SERVER_ERROR",
		message: expect.stringContaining("DESCOPE_MANAGEMENT_KEY not configured"),
	});
});
