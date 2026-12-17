import { createRouterClient, os } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ConnectionTokenLookupError } from "@tedix/auth/connection-token-errors";
import type { BaseContext } from "../../orpc";
import { userContext } from "../../test-context";

const mocks = vi.hoisted(() => ({
	fetchConnectionToken: vi.fn(),
	fetchConnectionTokenByScopes: vi.fn(),
}));

vi.mock("@tedix/auth/connections", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/connections")>()),
	fetchConnectionToken: mocks.fetchConnectionToken,
}));
vi.mock("@tedix/auth/connection-token-scopes", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/auth/connection-token-scopes")
	>()),
	fetchConnectionTokenByScopes: mocks.fetchConnectionTokenByScopes,
}));
vi.mock("../../../lib/descope-management", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../lib/descope-management")>()),
	getDescopeManagement: () => ({}),
}));
vi.mock("../../orpc-forwarded-identity", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../orpc-forwarded-identity")>()),
	withAuth: os
		.$context<BaseContext>()
		.middleware(({ context, next }) => next({ context })),
}));

import { fetchToken } from "./connection-tokens";

const client = () =>
	createRouterClient(
		{ fetchToken },
		{
			context: userContext({
				claims: { scopes: ["platform:admin"] },
			}),
		},
	);

describe("connections.fetchToken", () => {
	beforeEach(() => vi.resetAllMocks());

	it.each([
		["without scopes", undefined, "fetchConnectionToken"],
		["with scopes", ["read"], "fetchConnectionTokenByScopes"],
	] as const)(
		"maps a Token Vault lookup failure to 503 %s",
		async (_name, scopes, lookup) => {
			mocks[lookup].mockRejectedValue(
				new ConnectionTokenLookupError(500, { lookupKind: "user_latest" }),
			);
			await expect(
				client().fetchToken({ providerId: "example", scopes }),
			).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
				message:
					"Connection credential lookup unavailable (upstream status 500, user_latest)",
				cause: {
					reason: "token_vault_lookup_failed",
					reasonDetail: "user_latest",
				},
			});
		},
	);

	it("keeps other failures as they are", async () => {
		mocks.fetchConnectionToken.mockRejectedValue(new Error("boom"));
		await expect(
			client().fetchToken({ providerId: "example" }),
		).rejects.not.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});
});
