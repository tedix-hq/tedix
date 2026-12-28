import { summarizeCredential } from "./connections/credential-summary";
import type { DbClient } from "@tedix/db/client";
import type { ConnectionProviderRow } from "@tedix/db/schema/connection-providers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { composeApiKeyCredential } from "./connections/api-key-credential";
import {
	buildCredentialResolutionTargets,
	buildLabeledProviderCandidates,
	resolveTokenPreferringLabel,
} from "./connections/connection-candidates";
import {
	enforceConnectionProviderIssuerPin,
	resolveCredentialChain,
	type CredentialChainArgs,
} from "./connections/policy-resolution";
import type { ProviderAuditDiscovery } from "./connections/provider-audit-types";
import { auditOutboundAppRecord } from "./connections/provider-audit";
import { discoverOutboundAppMetadataForAudit } from "./connections/provider-discovery";
import { buildProviderProvisioning } from "./connections/provider-provisioning";
import { collectReferencedProviders } from "./connections/provider-references";
import { resolveConnectionProviderTemplate } from "./connections/provider-template";
import { chooseEffectiveConsentScopes } from "./connections/url-and-scopes";

const baseArgs = {
	descopeTenantId: "org_descope_1",
	callerUserId: "user_caller_1",
	ownerUserId: "user_owner_1",
	actingUserOwnsOrganization: true,
};

afterEach(() => vi.restoreAllMocks());

/**
 * Minimal drizzle double, mirroring
 * packages/db/src/queries/connection-providers.test.ts's makeDb, seeded with
 * the handful of real provider rows these tests depend on.
 */
function providerRow(
	overrides: Partial<ConnectionProviderRow>,
): ConnectionProviderRow {
	return {
		id: "example",
		name: "Example",
		description: "",
		icon: "",
		category: "development",
		type: "oauth",
		descopeAppId: null,
		descopeAppAliases: null,
		sortOrder: 0,
		recommendedScope: "user",
		supportedScopes: ["tenant", "user"],
		requiredScopes: [],
		credentialProfile: null,
		oauthConfig: null,
		pinnedIssuer: null,
		authorizationResponseIssSupported: null,
		createdAt: null,
		updatedAt: null,
		...overrides,
	};
}

const PROVIDER_FIXTURES: ConnectionProviderRow[] = [
	// Compound multi-field credential (two inputs joined by a template). Not a
	// real provider.
	providerRow({
		id: "compound-api-key",
		type: "api_key",
		descopeAppId: "compound-api-key",
		supportedScopes: ["tenant"],
		recommendedScope: "tenant",
		credentialProfile: {
			inputFields: [
				{ name: "projectId", label: "Project ID", type: "text" },
				{ name: "managementKey", label: "Management key", type: "password" },
			],
			tokenTemplate: "{projectId}:{managementKey}",
		},
	}),
	providerRow({
		id: "google-gmail",
		name: "Gmail",
		descopeAppId: "google-gmail",
	}),
	providerRow({
		id: "cloudflare",
		descopeAppId: "cloudflare",
		supportedScopes: ["tenant"],
		recommendedScope: "tenant",
	}),
];

function makeTestDb(
	rows: ConnectionProviderRow[] = PROVIDER_FIXTURES,
): DbClient {
	const node = {
		from: () => node,
		where: () => node,
		orderBy: () => Promise.resolve(rows),
		limit: () => Promise.resolve(rows),
	};
	const policyQuery = {
		from: () => policyQuery,
		where: () => policyQuery,
		limit: () => Promise.resolve([{ policy: null }]),
	};
	return {
		query: {
			organizations: {
				findFirst: async () => ({ id: "org-1", slug: "acme" }),
			},
		},
		select: (fields?: { policy?: unknown }) =>
			fields?.policy ? policyQuery : node,
	} as unknown as DbClient;
}

function makeSequentialReadDb(responses: unknown[][]): DbClient {
	const pending = [...responses];
	const select = () => {
		const result = Promise.resolve(pending.shift() ?? []);
		const orderBy = () => result;
		return {
			from: () => ({
				orderBy,
				where: () => Object.assign(result, { orderBy }),
			}),
		};
	};
	return { select } as unknown as DbClient;
}

const generatedProvider = {
	id: "billing-app",
	slug: "billing",
	metadata: {
		mcpConfig: {
			openApiSync: {
				connectionProviderId: "billing-api-key",
				authScopes: ["invoices:write"],
				credentialProfile: {
					inputFields: [
						{ name: "username", label: "API username", type: "text" },
						{ name: "password", label: "API password", type: "password" },
					],
					tokenTemplate: "{username}:{password}",
				},
			},
		},
	},
};

describe("connection credential scope resolution", () => {
	it("collects nested provider references and terminates on a cycle", async () => {
		const host = {
			id: "host-app",
			slug: "host",
			organizationId: "org-1",
			metadata: {
				mcpConfig: {
					connectionProviderId: "gmail",
					connectionScopes: ["gmail.readonly"],
					credentialProfile: { defaultScopes: ["gmail.default"] },
					aggregateApps: [
						{
							slug: "base",
							appId: "base-app",
							connectionProviderId: "calendar",
							connectionScopes: ["calendar.readonly"],
						},
					],
				},
			},
		};
		const base = {
			id: "base-app",
			slug: "base",
			organizationId: "org-1",
			metadata: {
				mcpConfig: {
					connectionProviderId: "gmail",
					connectionScopes: ["gmail.modify"],
					aggregateApps: [{ slug: "host", appId: "host-app" }],
				},
			},
		};
		const db = makeSequentialReadDb([
			[host],
			[
				{
					appId: "host-app",
					authType: "connection",
					connectionId: "tool-provider",
				},
			],
			[base],
			[
				{
					appId: "base-app",
					authType: "connection",
					connectionId: "nested-tool",
				},
			],
		]);

		const referenced = await collectReferencedProviders(db, "org-1");

		expect(referenced.complete).toBe(true);
		expect(referenced.references.get("tool-provider")).toEqual([
			{ appId: "host-app", appSlug: "host", source: "tool" },
		]);
		expect(referenced.ids).toEqual(
			new Set(["gmail", "calendar", "tool-provider", "nested-tool"]),
		);
		expect(referenced.connectionScopes.get("gmail")).toEqual([
			"gmail.readonly",
			"gmail.modify",
		]);
		expect(referenced.credentialProfiles.get("gmail")?.defaultScopes).toEqual([
			"gmail.default",
		]);
	});

	it("collects a platform app linked by ID even when the host shares its slug", async () => {
		const host = {
			id: "host-app",
			slug: "shared",
			organizationId: "org-1",
			metadata: {
				mcpConfig: {
					aggregateApps: [{ slug: "shared", appId: "platform-app" }],
				},
			},
		};
		const platform = {
			id: "platform-app",
			slug: "shared",
			name: "Platform app",
			organizationId: "platform-org",
			metadata: { mcpConfig: { connectionProviderId: "platform-provider" } },
		};
		const db = makeSequentialReadDb([
			[host],
			[], // Host tools
			[platform],
			[], // System policies
			[{ sourceOrganizationId: "platform-org" }],
			[
				{
					appId: platform.id,
					authType: "connection",
					connectionId: "platform-provider",
				},
			],
		]);

		const referenced = await collectReferencedProviders(db, "org-1");

		expect(referenced.complete).toBe(true);
		expect(referenced.ids).toEqual(new Set(["platform-provider"]));
		expect(referenced.references.get("platform-provider")).toEqual([
			{
				appId: platform.id,
				appSlug: platform.slug,
				appName: platform.name,
				source: "app",
			},
			{
				appId: platform.id,
				appSlug: platform.slug,
				appName: platform.name,
				source: "tool",
			},
		]);
	});

	it("reads which accounts an app uses from its tools before its own setting", async () => {
		const app = (id: string, connectionScope?: string) => ({
			id,
			slug: id,
			organizationId: "org-1",
			metadata: {
				mcpConfig: { connectionProviderId: "example", connectionScope },
			},
		});
		const db = makeSequentialReadDb([
			[app("no-setting"), app("personal", "user"), app("tool-decides", "user")],
			[
				{
					appId: "tool-decides",
					authType: "connection",
					connectionId: "example",
					connectionScope: "hybrid",
				},
			],
		]);

		const { accountScopes } = await collectReferencedProviders(db, "org-1");

		expect(accountScopes.get("example")).toEqual(
			new Map([
				["no-setting", new Set(["tenant"])],
				["personal", new Set(["user"])],
				["tool-decides", new Set(["hybrid"])],
			]),
		);
	});

	it("finds OAuth scopes in OpenAPI provisioning metadata", async () => {
		const referenced = await collectReferencedProviders(
			makeSequentialReadDb([[generatedProvider], []]),
			"org-1",
		);
		expect(referenced.connectionScopes.get("billing-api-key")).toEqual([
			"invoices:write",
		]);
	});

	it("resolves consent scopes from request, app config, and provider fallbacks", () => {
		const resolve = chooseEffectiveConsentScopes;
		const provider = providerRow({
			requiredScopes: ["provider.required"],
			credentialProfile: { defaultScopes: ["provider.default"] },
		});

		expect(
			resolve({
				requestedScopes: ["requested", "requested"],
				connectionScopes: ["app.scope"],
				provider,
			}),
		).toEqual(["requested"]);
		expect(resolve({ connectionScopes: ["app.scope"], provider })).toEqual([
			"app.scope",
		]);
		expect(
			resolve({
				credentialProfile: { defaultScopes: ["app.default"] },
				provider,
			}),
		).toEqual(["app.default"]);
		expect(resolve({ provider })).toEqual(["provider.default"]);
		expect(
			resolve({
				provider: { ...provider, credentialProfile: undefined },
			}),
		).toEqual(["provider.required"]);
	});

	const tenant = { kind: "tenant", tenantId: "org_descope_1" };
	const caller = { kind: "user", source: "caller", userId: "user_caller_1" };
	const owner = { kind: "user", source: "owner", userId: "user_owner_1" };
	const visiting = { actingUserOwnsOrganization: false };

	it.each([
		["tenant scope uses only the tenant", { scope: "tenant" }, [tenant]],
		["defaults to tenant scope", {}, [tenant]],
		[
			"user scope uses only the caller, never the tedi owner",
			{ scope: "user" },
			[caller],
		],
		[
			"hybrid scope tries users before the tenant",
			{ scope: "hybrid" },
			[caller, owner, tenant],
		],
		[
			"hybrid honors tenant-first",
			{ scope: "hybrid", preference: "tenant-first" },
			[tenant, caller, owner],
		],
		[
			"a visiting operator's hybrid skips the caller",
			{ scope: "hybrid", ...visiting },
			[tenant, owner],
		],
		[
			"a visiting operator's user scope stays bound to them",
			{ scope: "user", ...visiting },
			[caller],
		],
		[
			"explicit hybrid user-first opts a visitor into personal credentials",
			{ scope: "hybrid", preference: "user-first", ...visiting },
			[caller, owner, tenant],
		],
		[
			"the tedi owner is used only with no authenticated human",
			{ scope: "user", callerUserId: undefined },
			[owner],
		],
		[
			"user scope never falls back to the tenant",
			{ scope: "user", callerUserId: undefined, ownerUserId: undefined },
			[],
		],
	] as const)("%s", (_name, args, expected) => {
		expect(buildCredentialResolutionTargets({ ...baseArgs, ...args })).toEqual(
			expected,
		);
	});
});

describe("label-scoped credential resolution", () => {
	it("rejects malformed labels instead of probing arbitrary app ids", () => {
		expect(
			buildLabeledProviderCandidates("promptwatch-api-key", "bad label/../x"),
		).toEqual([]);
	});

	it("prefers the labeled credential for a provider with a credential suffix", async () => {
		const tokens: Record<string, { accessToken: string }> = {
			"promptwatch-api-key": { accessToken: "default-key" },
			"promptwatch-tedix": { accessToken: "tedix-key" },
		};

		const fetchTokenForProvider = vi.fn(
			async (providerId: string) => tokens[providerId] ?? null,
		);
		const result = await resolveTokenPreferringLabel({
			providerId: "promptwatch-api-key",
			label: "tedix",
			fetchTokenForProvider,
		});
		expect(result).toEqual({ accessToken: "tedix-key" });
		expect(fetchTokenForProvider).toHaveBeenCalledExactlyOnceWith(
			"promptwatch-tedix",
		);
	});
});

describe("MCP provider provisioning metadata", () => {
	it("composes generated provider credentials from org app metadata", async () => {
		await expect(
			composeApiKeyCredential({
				db: makeSequentialReadDb([[], [generatedProvider]]),
				organizationId: "org-1",
				providerId: "billing-api-key",
				credentialFields: {
					username: " Acme ",
					password: " secret ",
				},
				env: {} as never,
			}),
		).resolves.toBe("Acme:secret");
	});

	it("does not silently default a missing template field from the environment", async () => {
		// A `projectId` field used to be back-filled from env.DESCOPE_PROJECT_ID
		// for every provider, which would hand a non-Descope integration Descope's
		// project id. An unsupplied required field is now a caller error, not a silent default.
		await expect(
			composeApiKeyCredential({
				db: makeTestDb(),
				providerId: "compound-api-key",
				credentialFields: {
					managementKey: "K456",
				},
				env: { DESCOPE_PROJECT_ID: "Pdefault" } as never,
			}),
		).rejects.toThrow(/Project ID/);
	});

	it("refuses audit metadata redirects without fetching the destination", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () =>
			Response.redirect("http://127.0.0.1/", 302),
		);

		const discovery = await discoverOutboundAppMetadataForAudit(
			"https://mcp.example.com",
			fetchFn,
		);

		expect(discovery.error).toContain("302 redirect refused");
		expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
			"https://mcp.example.com/.well-known/oauth-protected-resource",
			expect.objectContaining({ redirect: "manual" }),
		);
	});

	it("stops reading an oversized audit metadata body with no declared length", async () => {
		const cancel = vi.fn();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(256 * 1024));
				controller.enqueue(new Uint8Array(1));
			},
			cancel,
		});
		const fetchFn = vi.fn<typeof fetch>(async () => new Response(stream));

		const discovery = await discoverOutboundAppMetadataForAudit(
			"https://mcp.example.com",
			fetchFn,
		);

		expect(discovery.error).toContain("metadata response is too large");
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("tries audit discovery URLs in MCP order for an issuer with a path", async () => {
		const resource = "https://mcp.example.com/mcp";
		const issuer = "https://auth.example.com/tenant/";
		const metadataUrl =
			"https://auth.example.com/tenant/.well-known/openid-configuration";
		const tokenUrl = "https://auth.example.com/tenant/token";
		const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("oauth-protected-resource")) {
				return Response.json({ resource, authorization_servers: [issuer] });
			}
			if (url === metadataUrl) {
				return Response.json({ issuer, token_endpoint: tokenUrl });
			}
			return new Response(null, { status: 404 });
		});

		const discovery = await discoverOutboundAppMetadataForAudit(
			resource,
			fetchFn as typeof fetch,
		);

		expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
			"https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
			"https://auth.example.com/.well-known/oauth-authorization-server/tenant",
			"https://auth.example.com/.well-known/openid-configuration/tenant",
			metadataUrl,
		]);
		expect(discovery).toMatchObject({
			authorizationServer: issuer,
			authorizationServerMetadataUrl: metadataUrl,
			tokenUrl,
			error: null,
		});
	});

	it("rejects audit metadata with a mismatched or missing issuer", async () => {
		const resource = "https://mcp.example.com/mcp";
		const issuer = "https://auth.example.com";
		const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("oauth-protected-resource")) {
				return Response.json({ resource, authorization_servers: [issuer] });
			}
			const token_endpoint = "https://auth.example.com/token";
			return url.endsWith("oauth-authorization-server")
				? Response.json({ issuer: `${issuer}/`, token_endpoint })
				: Response.json({ token_endpoint });
		});

		const discovery = await discoverOutboundAppMetadataForAudit(
			resource,
			fetchFn as typeof fetch,
		);

		expect(discovery).toMatchObject({
			authorizationServerMetadataUrl: null,
			tokenUrl: null,
			error: expect.stringContaining("issuer does not match"),
		});
	});

	it("rejects token scopes unsupported by the provider template", async () => {
		const providerTemplate = await resolveConnectionProviderTemplate({
			db: makeTestDb(PROVIDER_FIXTURES.filter((p) => p.id === "cloudflare")),
			providerId: "cloudflare",
		});

		expect(() =>
			buildProviderProvisioning({
				providerId: "cloudflare",
				connectionType: "oauth",
				connectionScope: "user",
				providerTemplate,
				credentialProfile: providerTemplate?.credentialProfile,
			}),
		).toThrow(/does not support user-scoped credentials/);
	});

	const discovery: ProviderAuditDiscovery = {
		protectedResourceMetadataUrl:
			"https://mcp.example.com/.well-known/oauth-protected-resource",
		authorizationServerMetadataUrl:
			"https://auth.example.com/.well-known/oauth-authorization-server",
		resource: "https://mcp.example.com/",
		authorizationServer: "https://auth.example.com/",
		authorizationUrl: "https://auth.example.com/authorize",
		tokenUrl: "https://auth.example.com/token",
		revocationUrl: null,
		dcrUrl: "https://auth.example.com/register",
		clientIdMetadataDocumentSupported: true,
		scopesSupported: [],
		authorizationServerScopesSupported: [],
		codeChallengeMethodsSupported: ["S256"],
		tokenEndpointAuthMethodsSupported: ["none"],
		error: null,
	};
	const app = {
		name: "Example",
		appType: "oauth",
		authorizationUrl: "https://auth.example.com/authorize",
		tokenUrl: "https://auth.example.com/token",
		pkce: true,
		logo: "https://example.com/logo.png",
	};

	it("flags DCR clients while accepting pre-registered clients when upstream offers CIMD", () => {
		const codes = (
			extra: Record<string, unknown>,
			providerTemplate?: Parameters<
				typeof auditOutboundAppRecord
			>[0]["providerTemplate"],
		) =>
			auditOutboundAppRecord({
				referencedByOrg: true,
				app: { ...app, ...extra },
				providerTemplate,
				discovery,
			}).issues.map((issue) => issue.code);

		const staticClient = {
			id: "static",
			useDcr: false,
			clientId: "client_123",
		};
		expect(codes(staticClient)).not.toContain("cimd_available_legacy_client");
		expect(
			codes(staticClient, {
				id: "example",
				name: "Example",
				description: "",
				icon: "",
				category: "development",
				type: "oauth",
				requiredScopes: [],
				supportedScopes: ["user"],
				recommendedScope: "user",
				registrationProvenance: "dcr_direct",
			}),
		).toContain("cimd_available_legacy_client");
		expect(codes({ id: "dcr", useDcr: true })).toContain(
			"cimd_available_legacy_client",
		);
		expect(
			codes({
				id: "migrated",
				useDcr: false,
				clientId:
					"https://api.tedix.dev/.well-known/oauth-client/tedix-mcp.json",
			}),
		).not.toContain("cimd_available_legacy_client");
	});

	it("flags disabled PKCE when upstream metadata supports S256", () => {
		const audit = auditOutboundAppRecord({
			referencedByOrg: true,
			app: { ...app, id: "static", clientId: "client_123", pkce: false },
			discovery,
		});

		expect(audit.issues.map((issue) => issue.code)).toContain("pkce_disabled");
	});
});

describe("issuer-pin drift gate (ADR tedi-client-oauth-cimd phase 1a)", () => {
	const gate = enforceConnectionProviderIssuerPin;
	it("passes for an unpinned row or a rediscovered pinned issuer", async () => {
		for (const pinnedIssuer of [null, "https://auth.linear.app/"]) {
			await expect(
				gate({
					db: makeTestDb([providerRow({ id: "linear", pinnedIssuer })]),
					providerId: "linear",
					discoveredIssuer: "https://auth.linear.app",
				}),
			).resolves.toBeUndefined();
		}
	});

	it("refuses fail-closed with CONFLICT when the rediscovered issuer drifts", async () => {
		await expect(
			gate({
				db: makeTestDb([
					providerRow({
						id: "linear",
						pinnedIssuer: "https://auth.linear.app",
					}),
				]),
				providerId: "linear",
				discoveredIssuer: "https://evil.example.com",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("connection inventory verification", () => {
	it("keeps failed refreshes visible without exposing the upstream error", () => {
		expect(
			summarizeCredential({
				ok: true,
				data: { accessToken: "", lastRefreshError: "secret invalid_grant" },
			}),
		).toEqual({
			state: "expired",
			reconnectNeeded: true,
			expiresAt: null,
			scopes: [],
		});
	});
	it("normalizes Descope int64 string expiries before output validation", () => {
		expect(
			summarizeCredential(
				{
					ok: true,
					data: { accessToken: "secret", accessTokenExpiry: "1787950000" },
				},
				1787950001000,
			),
		).toEqual({ state: "expired", expiresAt: 1787950000, scopes: [] });
		for (const accessTokenExpiry of ["unknown", "-1", 0, Infinity]) {
			expect(
				summarizeCredential({
					ok: true,
					data: { accessToken: "secret", accessTokenExpiry },
				}),
			).toEqual({ state: "present", expiresAt: null, scopes: [] });
		}
	});

	it.each([
		[403, "restricted"],
		[404, "missing"],
		[503, "unknown"],
	])("reports failed credential inspection %s as %s", (code, state) => {
		expect(summarizeCredential({ ok: false, code }).state).toBe(state);
	});
	it("shows a personal account Descope never stored as not connected", () => {
		const response = { ok: false, code: 401, error: { errorCode: "E151103" } };
		expect(summarizeCredential(response, Date.now(), true).state).toBe(
			"missing",
		);
		expect(summarizeCredential(response).state).toBe("restricted");
	});
	it("distinguishes an empty response from an empty token", () => {
		expect(summarizeCredential({ ok: true }).state).toBe("unknown");
		expect(
			summarizeCredential({ ok: true, data: { accessToken: "" } }).state,
		).toBe("missing");
	});

	it("withholds named slots while preserving BYOS metadata", () => {
		expect(
			summarizeCredential({
				ok: true,
				data: { accessToken: "opaque", externalIdentifier: "upstream-org" },
			}).state,
		).toBe("present");
		expect(
			summarizeCredential({
				ok: true,
				data: {
					accessToken: "opaque",
					externalIdentifier: "tedix_11111111-1111-4111-8111-111111111111",
				},
			}).state,
		).toBe("missing");
	});
});

describe("credential resolution against Token Vault", () => {
	function resolve(args: Partial<CredentialChainArgs> = {}) {
		return resolveCredentialChain(
			{
				authType: "user",
				user: { sub: "user-1" },
				db: makeTestDb(),
				env: {
					DESCOPE_PROJECT_ID: "P1",
					DESCOPE_MANAGEMENT_KEY: "K1",
					ENVIRONMENT: "production",
				},
			} as Parameters<typeof resolveCredentialChain>[0],
			{
				organizationId: "org-1",
				descopeTenantId: "tenant-1",
				providerId: "cloudflare",
				scope: "tenant",
				...args,
			},
		);
	}

	it("blocks a retired provider before looking up its retained credential", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(null, { status: 404 }));
		await expect(resolve({ providerId: "unregistered" })).rejects.toMatchObject(
			{
				code: "NOT_FOUND",
				message: expect.stringMatching(/retired/i),
			},
		);
		expect(fetchSpy).toHaveBeenCalledOnce();
	});

	it("serves a credential for a live outbound app without a registry row", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const { pathname } = new URL(new Request(input, init).url);
			if (pathname === "/v1/mgmt/outbound/app/unregistered") {
				return Response.json({ app: { id: "unregistered" } });
			}
			if (pathname === "/v1/mgmt/outbound/app/tenant/token/latest") {
				return Response.json({ token: { accessToken: "live-token" } });
			}
			return new Response(null, { status: 404 });
		});
		await expect(
			resolve({ providerId: "unregistered" }),
		).resolves.toMatchObject({
			accessToken: "live-token",
		});
	});

	it.each([
		{
			lastRefreshError: "secret invalid_grant",
			accessTokenExpiry: "4102444800",
		},
		{ lastRefreshTime: "100", accessTokenExpiry: "200" },
	])(
		"refuses refresh-failed credentials with actionable guidance %j",
		async (metadata) => {
			vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
				Response.json({
					token: { accessToken: "opaque", scopes: ["read"], ...metadata },
				}),
			);
			await expect(resolve({ scopes: ["read"] })).rejects.toMatchObject({
				code: "UNPROCESSABLE_CONTENT",
				message:
					"Reconnect cloudflare in Admin > Connections (/admin/connections)",
			});
		},
	);

	it.each([
		{
			labeledStatus: 200,
			selectedProvider: "cloudflare-project",
			accessToken: "project-token",
		},
		{
			labeledStatus: 403,
			selectedProvider: "cloudflare",
			accessToken: "default-token",
		},
	])(
		"selects $selectedProvider when the labeled tenant lookup returns $labeledStatus",
		async ({ labeledStatus, selectedProvider, accessToken }) => {
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const request = new Request(input, init);
				const { appId, tenantId } = (await request.json()) as {
					appId: string;
					tenantId: string;
				};
				if (tenantId !== "tenant-1") return Response.json({}, { status: 404 });
				if (appId === "cloudflare") {
					return Response.json({ token: { accessToken: "default-token" } });
				}
				if (appId === "cloudflare-project" && labeledStatus === 200) {
					return Response.json({ token: { accessToken: "project-token" } });
				}
				return Response.json({}, { status: 403 });
			});
			await expect(resolve({ label: "project" })).resolves.toMatchObject({
				accessToken,
				selectedCredential: {
					organizationId: "org-1",
					providerId: selectedProvider,
					scope: "tenant",
				},
			});
		},
	);

	it.each([401, 503])(
		"preserves upstream %s as unavailable rather than missing",
		async (status) => {
			vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
				Response.json({ errorCode: "E000" }, { status }),
			);
			await expect(resolve()).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
				cause: {
					reason: "credential_lookup_unavailable",
					reasonDetail: `tenant_latest:${status}`,
				},
			});
		},
	);
	it.each([
		// Shared first by default, though the tool would also take a personal account.
		{ args: {}, expired: "tenant", accountScopes: ["tenant"] },
		{
			args: { preference: "user-first" },
			expired: "tenant",
			accountScopes: ["tenant"],
		},
		{
			args: { preference: "user-first" },
			expired: "user",
			accountScopes: ["user"],
		},
		{ args: {}, expired: null, accountScopes: ["tenant"] },
		{
			args: { preference: "user-first" },
			expired: null,
			accountScopes: ["user", "tenant"],
		},
	] as const)(
		"names the accounts that can fix a hybrid lookup: $args with expired $expired",
		async ({ args, expired, accountScopes }) => {
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const { pathname } = new URL(new Request(input, init).url);
				const kind = pathname.includes("/tenant/") ? "tenant" : "user";
				return kind === expired
					? Response.json({
							token: {
								accessToken: "opaque",
								lastRefreshError: "invalid_grant",
							},
						})
					: Response.json({ errorCode: "E151103" }, { status: 401 });
			});
			await expect(
				resolve({ scope: "hybrid", callerUserId: "user-1", ...args }),
			).rejects.toMatchObject({
				code: expired ? "UNPROCESSABLE_CONTENT" : "NOT_FOUND",
				data: { accountScopes },
			});
		},
	);

	it.each([
		{
			args: { scope: "tenant", scopes: ["read"] },
			link: "https://acme.os.tedix.dev/admin/connections?connect=cloudflare",
		},
		{
			args: {
				scope: "user",
				callerUserId: "user-1",
				providerId: "google-gmail",
			},
			link: "https://acme.os.tedix.dev/account/connections?connect=google-gmail",
		},
	] as const)(
		"links to the correct connection page when no $args.scope token is stored",
		async ({ args, link }) => {
			vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
				Response.json({ errorCode: "E151103" }, { status: 401 }),
			);
			await expect(resolve(args)).rejects.toMatchObject({
				code: "NOT_FOUND",
				message: expect.stringContaining(link),
			});
		},
	);
});
