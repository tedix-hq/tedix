import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import {
	resolveWorkspaceResourceAvailabilities,
	resolveWorkspaceResourceAvailability,
} from "./os-workspace-resource-availability";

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

vi.mock("../rpc/routers/connections/policy-resolution", () => ({
	fetchNamedConnection: vi.fn(async () => mocks.token),
}));

const vault = vi.hoisted(() => {
	let inFlight = 0;
	const state = {
		maxInFlight: 0,
		connected: new Set<string>(),
		latest: [] as string[],
		scoped: [] as string[],
		tenantIds: 0,
	};
	// One simulated Descope round trip; 404 ("no token stored") becomes null.
	const call = async <T>(record: () => T): Promise<T> => {
		inFlight++;
		state.maxInFlight = Math.max(state.maxInFlight, inFlight);
		await new Promise((resolve) => setTimeout(resolve, 5));
		inFlight--;
		return record();
	};
	return { state, call };
});

vi.mock("@tedix/auth/client", () => ({ getManagementClient: () => ({}) }));
vi.mock("@tedix/db/queries/organizations", () => ({
	getOrganizationDescopeTenantId: vi.fn(async () => {
		vault.state.tenantIds++;
		return "tenant-1";
	}),
}));
vi.mock("@tedix/auth/connections", () => {
	const fetchTenantConnectionToken = (
		_client: unknown,
		appId: string,
	): Promise<{ accessToken: string; scopes: string[] } | null> =>
		vault.call(() => {
			vault.state.latest.push(appId);
			return vault.state.connected.has(appId)
				? { accessToken: "a", scopes: ["repo:read"] }
				: null;
		});
	return {
		fetchTenantConnectionToken,
		fetchTenantConnectionTokenByScopes: async (
			client: unknown,
			appId: string,
			tenantId: string,
			scopes: string[],
			fetchLatest = () => fetchTenantConnectionToken(client, appId),
		) => {
			await vault.call(() => vault.state.scoped.push(appId));
			const latest = await fetchLatest();
			return scopes.every((scope) => latest?.scopes.includes(scope))
				? latest
				: null;
		},
	};
});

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

	it("projects an available canonical connection without exposing its token", async () => {
		const result = await resolveWorkspaceResourceAvailability(
			context,
			resource,
			{
				...baseDependencies,
				resolveToken: async () => ({ expiresAt: 1_800_000_000 }),
			},
		);
		expect(result).toEqual({
			status: "available",
			reason: null,
			checkedAt: NOW.toISOString(),
		});
		expect(JSON.stringify(result)).not.toContain("token");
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

	it.each(["invalid", Number.NaN, Number.POSITIVE_INFINITY, -1])(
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

	it.each(["invalid", Number.NaN, Number.POSITIVE_INFINITY, -1])(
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

	it.each([undefined, null, 0])(
		"preserves non-expiring tenant expiration %s",
		async (expiresAt) => {
			const result = await resolveWorkspaceResourceAvailability(
				context,
				resource,
				{
					...baseDependencies,
					resolveToken: async () => ({ expiresAt }),
				},
			);

			expect(result.status).toBe("available");
		},
	);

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

	it.each(["tedix", "web"])(
		"treats tenant %s resources as available without a connection check",
		async (providerId) => {
			let checked = false;
			const result = await resolveWorkspaceResourceAvailability(
				context,
				{ ...resource, providerId, requiredScopes: [] },
				{
					...baseDependencies,
					resolveToken: async () => {
						checked = true;
						return null;
					},
				},
			);
			expect(result).toEqual({
				status: "available",
				reason: null,
				checkedAt: NOW.toISOString(),
			});
			expect(checked).toBe(false);

			const removed = await resolveWorkspaceResourceAvailability(
				context,
				{ ...resource, providerId, status: "removed" },
				baseDependencies,
			);
			expect(removed.status).toBe("not_executable");
		},
	);
});

describe("resolveWorkspaceResourceAvailabilities", () => {
	const listContext = {
		...context,
		env: {},
		db: {},
	} as unknown as BaseContext;

	beforeEach(() => {
		vault.state.maxInFlight = 0;
		vault.state.connected = new Set(["github"]);
		vault.state.latest = [];
		vault.state.scoped = [];
		vault.state.tenantIds = 0;
	});

	it("shares lookups across resources and matches one-by-one results", async () => {
		const resources = [
			resource,
			{ ...resource, requiredScopes: ["repo:read"] },
			{ ...resource, requiredScopes: ["repo:write", "repo:read"] },
			{ ...resource, requiredScopes: [] },
			{ ...resource, providerId: "slack", requiredScopes: ["chat:write"] },
			{ ...resource, providerId: "slack", requiredScopes: ["chat:write"] },
		];
		const batched = await resolveWorkspaceResourceAvailabilities(
			listContext,
			resources,
		);
		// github: 2 scope sets, 1 shared latest; slack: 1 scope set, 1 latest.
		expect(vault.state.scoped.sort()).toEqual(["github", "github", "slack"]);
		expect(vault.state.latest.sort()).toEqual(["github", "slack"]);
		expect(vault.state.tenantIds).toBe(1);

		const single = [];
		for (const item of resources)
			single.push(
				await resolveWorkspaceResourceAvailability(listContext, item),
			);
		expect(batched.map((result) => result.status)).toEqual(
			single.map((result) => result.status),
		);
		expect(batched.map((result) => result.status)).toEqual([
			"available",
			"available",
			"missing_connection",
			"available",
			"missing_connection",
			"missing_connection",
		]);
	});

	it("keeps at most four Descope calls in flight", async () => {
		const resources = Array.from({ length: 10 }, (_, index) => ({
			...resource,
			providerId: `app-${index}`,
			requiredScopes: [],
		}));
		const results = await resolveWorkspaceResourceAvailabilities(
			listContext,
			resources,
		);
		expect(vault.state.latest).toHaveLength(10);
		expect(vault.state.maxInFlight).toBe(4);
		expect(results.every((r) => r.status === "missing_connection")).toBe(true);
	});
});
