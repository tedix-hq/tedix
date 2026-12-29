import { createRouterClient } from "@orpc/server";
import * as authClient from "@tedix/auth/client";
import * as appQueries from "@tedix/db/queries/apps";
import * as providers from "@tedix/db/queries/connection-providers";
import * as personalConnections from "@tedix/db/queries/personal-connection-records";
import * as organizations from "@tedix/db/queries/organizations/records";
import * as toolQueries from "@tedix/db/queries/tools/discovery";
import * as visibility from "@tedix/db/queries/visible-connection-providers";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { userContext } from "../test-context";
import { connectionsContractRouter } from "./connections";
import { buildCredentialResolutionTargets } from "./connections/connection-candidates";
import { lookupDefaultCredential } from "./connections/default-credential-resolution";

beforeEach(() => {
	vi.spyOn(
		appQueries,
		"listAppReferenceMetadataByOrganization",
	).mockResolvedValue([]);
	vi.spyOn(providers, "listConnectionProviderSettings").mockResolvedValue([]);
	vi.spyOn(visibility, "readConnectionProviderVisibility").mockResolvedValue(
		() => true,
	);
	vi.spyOn(
		providers,
		"listConnectionProviderOwnershipAppIds",
	).mockResolvedValue([]);
});
afterEach(() => vi.restoreAllMocks());

it.each([
	[
		{
			lastRefreshError: "secret invalid_grant",
			accessTokenExpiry: "4102444800",
		},
		"reconnect_needed",
	],
	[
		{ lastRefreshError: "secret invalid_grant", accessToken: "" },
		"reconnect_needed",
	],
	[{ lastRefreshTime: "100", accessTokenExpiry: "200" }, "reconnect_needed"],
	// The provider was briefly unavailable; the access is still valid.
	[
		{ lastRefreshError: "status 503", accessTokenExpiry: "4102444800" },
		"connected",
	],
	[
		{ lastRefreshError: "status 503", accessTokenExpiry: "200" },
		"reconnect_needed",
	],
	[
		{
			lastRefreshTime: "100",
			accessTokenExpiry: "4102444800",
			lastRefreshError: "",
		},
		"connected",
	],
	[{ accessTokenExpiry: "200" }, "expired"],
] as const)(
	"get_user_connections projects refresh metadata %j",
	async (metadata, status) => {
		const app = {
			id: "mail",
			name: "Mail",
			authorizationUrl: "https://mail.example/authorize",
		};
		const token = { accessToken: "opaque", scopes: ["read"], ...metadata };
		const fetchToken = vi.fn(async () => ({ ok: true, data: token }));
		vi.spyOn(authClient, "getManagementClient").mockReturnValue({
			management: {
				outboundApplication: {
					loadAllApplications: async () => ({ ok: true, data: [app] }),
					listAppsWithUserToken: async () => ({ ok: true, data: [app.id] }),
					fetchToken,
					fetchTenantToken: fetchToken,
				},
			},
		} as never);
		vi.spyOn(organizations, "getOrganizationById").mockResolvedValue({
			descopeTenantId: "tenant",
		} as never);
		vi.spyOn(providers, "listConnectionProviders").mockResolvedValue([]);
		const client = createRouterClient(connectionsContractRouter, {
			context: {
				authType: "user",
				organizationId: "org",
				db: {},
				headers: new Headers(),
				env: { DESCOPE_PROJECT_ID: "project", DESCOPE_MANAGEMENT_KEY: "key" },
				user: { sub: "owner", permissions: ["apps:read"], roles: [] },
			} as BaseContext,
		});
		const result = await client.getUserConnections({});
		expect(result.data).toHaveLength(2);
		expect(result.data.map((row) => row.status)).toEqual([status, status]);
		expect(JSON.stringify(result)).not.toMatch(
			/opaque|secret|lastRefreshError|accessToken/,
		);
		expect(fetchToken).toHaveBeenCalledWith("mail", "owner", undefined, {
			forceRefresh: false,
		});
	},
);

it("get_user_connections reports a failed check as unchecked, not absent, and bounds parallel checks", async () => {
	const apps = Array.from({ length: 20 }, (_, i) => ({
		id: `app-${i}`,
		name: `App ${i}`,
	}));
	let inFlight = 0;
	let peak = 0;
	const fetchTenantToken = vi.fn(async (appId: string) => {
		inFlight++;
		peak = Math.max(peak, inFlight);
		await new Promise((resolve) => setTimeout(resolve, 1));
		inFlight--;
		if (appId === "app-3") return { ok: false, code: 503 };
		if (appId === "app-4")
			return { ok: false, code: 401, error: { errorCode: "E151103" } };
		return { ok: false, code: 404 };
	});
	vi.spyOn(authClient, "getManagementClient").mockReturnValue({
		management: {
			outboundApplication: {
				loadAllApplications: async () => ({ ok: true, data: apps }),
				listAppsWithUserToken: async () => ({ ok: true, data: [] }),
				fetchToken: async () => ({ ok: false, code: 404 }),
				fetchTenantToken,
			},
		},
	} as never);
	vi.spyOn(organizations, "getOrganizationById").mockResolvedValue({
		descopeTenantId: "tenant",
	} as never);
	vi.spyOn(providers, "listConnectionProviders").mockResolvedValue([]);
	const logged = vi.spyOn(console, "error").mockImplementation(() => {});
	const client = createRouterClient(connectionsContractRouter, {
		context: {
			authType: "user",
			organizationId: "org",
			db: {},
			headers: new Headers(),
			env: { DESCOPE_PROJECT_ID: "project", DESCOPE_MANAGEMENT_KEY: "key" },
			user: { sub: "owner", permissions: ["apps:read"], roles: [] },
		} as BaseContext,
	});
	const result = await client.getUserConnections({});
	expect(result.data).toEqual([]);
	expect(result.unchecked).toEqual([
		{ appId: "app-3", providerName: "App 3", tokenScope: "tenant" },
	]);
	expect(peak).toBeLessThanOrEqual(6);
	expect(logged).toHaveBeenCalledTimes(1);
	expect(logged.mock.calls[0]?.[1]).toMatchObject({
		appId: "app-3",
		upstreamStatus: 503,
		lookupKind: "tenant_latest",
	});
});

it("stores and selects a member's personal key only in the organization where it was saved", async () => {
	const providerId = "service-key";
	const apiKey = "fictional-personal-key";
	const env = {
		DESCOPE_PROJECT_ID: "project",
		DESCOPE_MANAGEMENT_KEY: "key",
	} as CloudflareEnv;
	const member = (organizationId: string) =>
		userContext({ organizationId, env, permissions: ["apps:read"] });
	const stored = new Map<string, string>();
	const uploadUserApiKey = vi.fn(
		async (_appId: string, userId: string, value: string, tenantId: string) => {
			stored.set(`${tenantId}:${userId}`, value);
			return { ok: true };
		},
	);
	vi.spyOn(authClient, "getManagementClient").mockReturnValue({
		management: {
			outboundApplication: {
				loadAllApplications: async () => ({
					ok: true,
					data: [{ id: providerId, name: "Service" }],
				}),
				listAppsWithUserToken: async () => ({ ok: true, data: [] }),
				uploadUserApiKey,
				fetchToken: async (
					_appId: string,
					userId: string,
					tenantId?: string,
				) => {
					// Even a broad lookup returning a tenant-associated record
					// must not make that key available in another organization.
					const vaultTenantId = tenantId ?? "first-tenant";
					const value = stored.get(`${vaultTenantId}:${userId}`);
					return value
						? {
								ok: true,
								data: { tenantId: vaultTenantId, accessToken: value },
							}
						: { ok: false, code: 404 };
				},
				fetchTenantToken: async () => ({
					ok: true,
					data: { accessToken: "fictional-organization-key" },
				}),
			},
		},
	} as never);
	vi.spyOn(providers, "listConnectionProviders").mockResolvedValue([]);
	vi.spyOn(providers, "getConnectionProviderByDescopeAppId").mockResolvedValue(
		undefined,
	);
	vi.spyOn(organizations, "getOrganizationById").mockImplementation(
		async (_db, id) =>
			({
				id,
				descopeTenantId: `${id}-tenant`,
			}) as never,
	);
	vi.spyOn(
		appQueries,
		"listAppReferenceMetadataByOrganization",
	).mockImplementation(async (_db, id) => [
		{
			id: "installed-app",
			slug: "installed",
			name: "Installed",
			metadata: {
				mcpConfig: {
					connectionProviderId: providerId,
					connectionScope: id === "shared-only" ? "tenant" : "hybrid",
				},
			},
		},
	]);
	vi.spyOn(toolQueries, "listConnectionToolPoliciesByAppIds").mockResolvedValue(
		[],
	);
	const input = { providerId, apiKey, tokenScope: "user" } as const;
	const clientFor = (id: string) =>
		createRouterClient(connectionsContractRouter, { context: member(id) });
	await expect(
		clientFor("shared-only").storeApiKey(input),
	).rejects.toMatchObject({
		code: "BAD_REQUEST",
		message:
			"This provider does not accept personal API keys in this organization",
	});
	expect(uploadUserApiKey).not.toHaveBeenCalled();
	uploadUserApiKey.mockResolvedValueOnce({ ok: true });
	await expect(clientFor("first").storeApiKey(input)).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
		message:
			"Tedix could not confirm the personal API key in this organization. Try saving it again.",
	});
	const record = vi
		.spyOn(personalConnections, "updatePersonalConnections")
		.mockResolvedValue();
	await expect(clientFor("first").storeApiKey(input)).resolves.toMatchObject({
		success: true,
	});
	expect(record).toHaveBeenCalledExactlyOnceWith(expect.anything(), "user-1", {
		connected: [`first:${providerId}`],
	});

	for (const [organizationId, expectedScope] of [
		["first", "user"],
		["second", "tenant"],
	] as const) {
		const connections = await clientFor(organizationId).getUserConnections({});
		expect(connections.data.map((entry) => entry.tokenScope)).toEqual(
			expectedScope === "user" ? ["tenant", "user"] : ["tenant"],
		);
		const args = {
			organizationId,
			descopeTenantId: `${organizationId}-tenant`,
			providerId,
			scope: "hybrid",
			preference: "user-first",
			callerUserId: "user-1",
		} as const;
		const { selected } = await lookupDefaultCredential(
			member(organizationId),
			args,
			buildCredentialResolutionTargets(args),
			async () => {},
		);
		expect(selected?.selectedCredential).toMatchObject({
			organizationId,
			scope: expectedScope,
		});
		expect(selected?.token.accessToken).toBe(
			expectedScope === "user" ? apiKey : "fictional-organization-key",
		);
	}
});
