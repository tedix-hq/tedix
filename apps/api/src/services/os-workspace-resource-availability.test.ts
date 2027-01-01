import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { resolveWorkspaceResourceAvailability } from "./os-workspace-resource-availability";

const mocks = vi.hoisted(() => ({
	account: {
		tokenIds: ["token-1"],
		tokenSub: "account-1",
	},
	token: {
		id: "token-1",
		tokenSub: "account-1",
		scopes: ["repo:read"],
		expiresAt: undefined as number | string | null | undefined,
	},
}));

vi.mock("@tedix/db/queries/connection-instances", () => ({
	getConnectionInstance: vi.fn(async () => mocks.account),
}));

vi.mock("../rpc/routers/connections/connection-candidates", () => ({
	fetchNamedConnection: vi.fn(async () => mocks.token),
}));

const NOW = new Date("2026-08-21T12:00:00.000Z");
const context = {
	descopeUserId: "user-1",
	user: { sub: "user-1" },
} as unknown as BaseContext;
const resource = {
	organizationId: "org-1",
	providerId: "github",
	connectionScope: "tenant" as const,
	requiredScopes: ["repo:read"],
	status: "active" as const,
};
const baseDependencies = {
	now: () => NOW,
	resolveTenantId: async () => "tenant-1",
};

describe("resolveWorkspaceResourceAvailability", () => {
	beforeEach(() => {
		mocks.token.expiresAt = undefined;
	});

	it("fails closed for missing, expired, and failed checks", async () => {
		const missing = await resolveWorkspaceResourceAvailability(
			context,
			resource,
			{
				...baseDependencies,
				resolveToken: async () => null,
			},
		);
		const expired = await resolveWorkspaceResourceAvailability(
			context,
			resource,
			{
				...baseDependencies,
				resolveToken: async () => ({ expiresAt: 1 }),
			},
		);
		const failed = await resolveWorkspaceResourceAvailability(
			context,
			resource,
			{
				...baseDependencies,
				resolveToken: async () => {
					throw new Error("provider unavailable");
				},
			},
		);
		expect(missing.status).toBe("missing_connection");
		expect(expired.status).toBe("expired_connection");
		expect(failed.status).toBe("check_failed");
	});

	it.each(["invalid", -1])(
		"fails closed for malformed tenant expiration %s",
		async (expiresAt) => {
			const result = await resolveWorkspaceResourceAvailability(
				context,
				resource,
				{
					...baseDependencies,
					resolveToken: async () => ({ expiresAt }),
				},
			);

			expect(result.status).toBe("expired_connection");
		},
	);

	it.each(["invalid", -1])(
		"fails closed for malformed personal expiration %s",
		async (expiresAt) => {
			mocks.token.expiresAt = expiresAt;
			const result = await resolveWorkspaceResourceAvailability(
				{ ...context, authType: "user" } as BaseContext,
				{
					...resource,
					connectionScope: "user",
					personalOwnerUserId: "user-1",
					connectionInstanceId: "connection-1",
				},
				{ now: () => NOW },
			);

			expect(result.status).toBe("expired_connection");
		},
	);

	it("checks a skill-linked app row against its app, not as a platform reference", async () => {
		const appLink = {
			...resource,
			providerId: "tedix",
			resourceType: "connection",
			providerResourceId: "github",
			requiredScopes: [],
		};
		const seen: string[] = [];
		const unbound = await resolveWorkspaceResourceAvailability(
			context,
			appLink,
			{
				...baseDependencies,
				resolveAppProviderId: async () => "github",
				resolveToken: async (input) => {
					seen.push(input.providerId);
					return null;
				},
			},
		);
		expect(unbound.status).toBe("missing_connection");
		expect(seen).toEqual(["github"]);

		const missingApp = await resolveWorkspaceResourceAvailability(
			context,
			appLink,
			{ ...baseDependencies, resolveAppProviderId: async () => null },
		);
		expect(missingApp.status).toBe("missing_connection");
		expect(missingApp.reason).toBe(
			"The app this skill uses is no longer in the organization.",
		);
	});

	it("never resolves a removed resource", async () => {
		let checked = false;
		const result = await resolveWorkspaceResourceAvailability(
			context,
			{ ...resource, status: "removed" },
			{
				...baseDependencies,
				resolveToken: async () => {
					checked = true;
					return {};
				},
			},
		);
		expect(result.status).toBe("not_executable");
		expect(checked).toBe(false);
	});
});
