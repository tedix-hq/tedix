import { summarizeCredential } from "./connections/credential-summary";
import type { DbClient } from "@tedix/db/client";
import type { ConnectionProviderRow } from "@tedix/db/schema/connection-providers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	buildCredentialResolutionTargets,
	buildLabeledProviderCandidates,
	resolveTokenPreferringLabel,
} from "./connections/connection-candidates";
import {
	enforceConnectionProviderIssuerPin,
	resolveCredentialChain,
} from "./connections/policy-resolution";
import {
	auditOutboundAppRecord,
	composeApiKeyCredential,
	discoverOutboundAppMetadataForAudit,
	resolveConnectionProviderTemplate,
} from "./connections/provider-discovery";
import { buildProviderProvisioning } from "./connections/provider-provisioning";
import { collectReferencedProviders } from "./connections/provider-references";
import { chooseEffectiveConsentScopes } from "./connections/url-and-scopes";

const baseArgs = {
	descopeTenantId: "org_descope_1",
	callerUserId: "user_caller_1",
	ownerUserId: "user_owner_1",
	actingUserOwnsOrganization: true,
};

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
		type: "oauth",
		descopeAppId: "google-gmail",
		supportedScopes: ["tenant", "user"],
		recommendedScope: "user",
		credentialProfile: {
			defaultScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
		},
	}),
	providerRow({
		id: "cloudflare",
		type: "oauth",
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
	return {
		select: (fields?: { policy?: unknown }) =>
			fields?.policy
				? {
						...node,
						from() {
							return this;
						},
						where() {
							return this;
						},
						limit: () => Promise.resolve([{ policy: null }]),
					}
				: node,
	} as unknown as DbClient;
}

function makeSequentialReadDb(responses: unknown[][]): DbClient {
	const pending = [...responses];
	const node = {
		from: () => node,
		where: () => Promise.resolve(pending.shift() ?? []),
	};
	return { select: () => node } as unknown as DbClient;
}

describe("connection credential scope resolution", () => {
	it("collects provider references in bounded breadth-first waves", async () => {
		const host = {
			id: "host-app",
			slug: "host",
			metadata: {
				mcpConfig: {
					connectionProviderId: "gmail",
					connectionScopes: ["gmail.readonly"],
					credentialProfile: { defaultScopes: ["gmail.default"] },
					aggregateApps: [
						{
							slug: "base",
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
					aggregateApps: [{ slug: "host" }],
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
		expect([...referenced.ids]).toEqual([
			"gmail",
			"calendar",
			"tool-provider",
			"nested-tool",
		]);
		expect(referenced.connectionScopes.get("gmail")).toEqual([
			"gmail.readonly",
			"gmail.modify",
		]);
		expect(referenced.credentialProfiles.get("gmail")?.defaultScopes).toEqual([
			"gmail.default",
		]);
	});

	it("resolves provider metadata stored by OpenAPI app provisioning", async () => {
		const base = {
			id: "facturama-base",
			slug: "facturama",
			metadata: {
				mcpConfig: {
					openApiSync: {
						connectionProviderId: "facturama-api-key",
						authScopes: ["invoices:write"],
						credentialProfile: {
							inputFields: [
								{ name: "username", label: "API username", type: "text" },
								{
									name: "password",
									label: "API password",
									type: "password",
								},
							],
							tokenTemplate: "{username}:{password}",
							authTemplate: "Basic {token}",
							authEncoding: "base64",
						},
					},
				},
			},
		};
		const db = makeSequentialReadDb([[base], []]);

		const referenced = await collectReferencedProviders(db, "org-1");

		expect([...referenced.ids]).toEqual(["facturama-api-key"]);
		expect(referenced.connectionScopes.get("facturama-api-key")).toEqual([
			"invoices:write",
		]);
		expect(
			referenced.credentialProfiles.get("facturama-api-key")?.inputFields,
		).toEqual([
			{ name: "username", label: "API username", type: "text", required: true },
			{
				name: "password",
				label: "API password",
				type: "password",
				required: true,
			},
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
			"a visiting human without a tedi owner uses their own token",
			{ scope: "user", ownerUserId: undefined, ...visiting },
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
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("rejects malformed labels instead of probing arbitrary app ids", () => {
		expect(
			buildLabeledProviderCandidates("promptwatch-api-key", "bad label/../x"),
		).toEqual([]);
		expect(
			buildLabeledProviderCandidates("promptwatch-api-key", "   "),
		).toEqual([]);
	});

	describe("resolveTokenPreferringLabel", () => {
		const tokens: Record<string, { accessToken: string }> = {
			"promptwatch-api-key": { accessToken: "default-key" },
			"promptwatch-tedix": { accessToken: "tedix-key" },
		};

		it("prefers the label-scoped credential when the label matches", async () => {
			const fetchTokenForProvider = vi.fn(async (providerId: string) =>
				providerId in tokens ? tokens[providerId]! : null,
			);
			const result = await resolveTokenPreferringLabel({
				providerId: "promptwatch-api-key",
				label: "tedix",
				fetchTokenForProvider,
			});
			expect(result).toEqual({ accessToken: "tedix-key" });
			// Resolved on the first labeled candidate — never touched the default.
			expect(fetchTokenForProvider).toHaveBeenCalledTimes(1);
			expect(fetchTokenForProvider).toHaveBeenCalledWith("promptwatch-tedix");
		});

		it("falls back to the default credential with a warn when the label has no match", async () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const fetchTokenForProvider = vi.fn(async (providerId: string) =>
				providerId === "tavily-api-key" ? { accessToken: "org-key" } : null,
			);
			const result = await resolveTokenPreferringLabel({
				providerId: "tavily-api-key",
				label: "tedix",
				fetchTokenForProvider,
			});
			expect(result).toEqual({ accessToken: "org-key" });
			expect(fetchTokenForProvider).toHaveBeenLastCalledWith("tavily-api-key");
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0]?.[0]).toContain("No labeled credential");
			expect(warn.mock.calls[0]?.[0]).toContain("tavily-api-key");
		});

		it("returns null (NOT_FOUND upstream) when neither labeled nor default resolves", async () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const fetchTokenForProvider = vi.fn(async () => null);
			const result = await resolveTokenPreferringLabel({
				providerId: "promptwatch-api-key",
				label: "tedix",
				fetchTokenForProvider,
			});
			expect(result).toBeNull();
			expect(warn).toHaveBeenCalledTimes(1);
		});
	});
});

describe("MCP provider provisioning metadata", () => {
	it("composes generated provider credentials from org app metadata", async () => {
		const base = {
			id: "facturama-base",
			slug: "facturama",
			metadata: {
				mcpConfig: {
					openApiSync: {
						connectionProviderId: "facturama-api-key",
						credentialProfile: {
							inputFields: [
								{ name: "username", label: "API username", type: "text" },
								{
									name: "password",
									label: "API password",
									type: "password",
								},
							],
							tokenTemplate: "{username}:{password}",
						},
					},
				},
			},
		};
		let selectCount = 0;
		const db = {
			select: () => {
				selectCount += 1;
				const node = {
					from: () => node,
					where: () => Promise.resolve(selectCount === 2 ? [base] : []),
					orderBy: () => Promise.resolve([]),
				};
				return node;
			},
		} as unknown as DbClient;

		await expect(
			composeApiKeyCredential({
				db,
				organizationId: "org-1",
				providerId: "facturama-api-key",
				credentialFields: {
					username: " Acme ",
					password: " secret ",
				},
				env: {} as never,
			}),
		).resolves.toBe("Acme:secret");
	});

	it("refuses credentials for a provider with no D1 row and no Descope outbound app", async () => {
		// Descope keeps serving a deleted outbound app's tenant API-key token and
		// offers no way to delete it, so the retirement check lives here.
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response("", { status: 404 }));
		try {
			await expect(
				resolveCredentialChain(
					{
						db: makeTestDb(),
						env: {
							DESCOPE_PROJECT_ID: "P1",
							DESCOPE_MANAGEMENT_KEY: "K1",
						},
					} as never,
					{
						organizationId: "org-1",
						descopeTenantId: "org_tedix",
						providerId: "descope-api-key",
					},
				),
			).rejects.toThrow(/retired/i);
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("still serves unregistered providers whose Descope outbound app is live", async () => {
		// Referenced providers without a connection_providers row can still be
		// live — they must not be severed.
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ app: { id: "descope" } }), {
				status: 200,
			}),
		);
		try {
			await expect(
				resolveCredentialChain(
					{
						db: makeTestDb(),
						env: {
							DESCOPE_PROJECT_ID: "P1",
							DESCOPE_MANAGEMENT_KEY: "K1",
						},
					} as never,
					{
						organizationId: "org-1",
						descopeTenantId: "org_tedix",
						providerId: "descope",
					},
				),
			).rejects.not.toThrow(/retired/i);
		} finally {
			fetchSpy.mockRestore();
		}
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

		expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
			"https://mcp.example.com/.well-known/oauth-protected-resource/mcp",
			"https://auth.example.com/.well-known/oauth-authorization-server",
			"https://auth.example.com/.well-known/openid-configuration",
		]);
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

	it("flags DCR clients while accepting pre-registered clients when upstream offers CIMD", () => {
		const discovery = {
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
			app: {
				id: "google-drive",
				name: "Google Drive",
				appType: "oauth",
				clientId: "google-client",
				authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
				authorizationUrlParams: [
					{ key: "resource", value: "https://drivemcp.googleapis.com/mcp" },
				],
				tokenUrl: "https://oauth2.googleapis.com/token",
				tokenUrlParams: [
					{ key: "resource", value: "https://drivemcp.googleapis.com/mcp" },
				],
				pkce: false,
				defaultScopes: [
					"openid",
					"https://www.googleapis.com/auth/drive.readonly",
				],
				logo: "https://example.com/logo.png",
			},
			discovery: {
				protectedResourceMetadataUrl:
					"https://drivemcp.googleapis.com/.well-known/oauth-protected-resource/mcp",
				authorizationServerMetadataUrl:
					"https://accounts.google.com/.well-known/oauth-authorization-server",
				resource: "https://drivemcp.googleapis.com/mcp",
				authorizationServer: "https://accounts.google.com/",
				authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
				tokenUrl: "https://oauth2.googleapis.com/token",
				revocationUrl: null,
				dcrUrl: null,
				clientIdMetadataDocumentSupported: false,
				scopesSupported: ["https://www.googleapis.com/auth/drive.readonly"],
				authorizationServerScopesSupported: [],
				codeChallengeMethodsSupported: ["plain", "S256"],
				tokenEndpointAuthMethodsSupported: ["client_secret_post"],
				error: null,
			},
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
		const drifted = gate({
			db: makeTestDb([
				providerRow({
					id: "linear",
					pinnedIssuer: "https://auth.linear.app",
				}),
			]),
			providerId: "linear",
			discoveredIssuer: "https://evil.example.com",
		});
		await expect(drifted).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(drifted).rejects.toThrow(/issuer drift|pinned to issuer/);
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
		for (const accessTokenExpiry of [
			"",
			"unknown",
			"Infinity",
			"-1",
			0,
			Infinity,
			NaN,
		]) {
			expect(
				summarizeCredential({
					ok: true,
					data: { accessToken: "secret", accessTokenExpiry },
				}),
			).toEqual({ state: "present", expiresAt: null, scopes: [] });
		}
	});

	it.each([401, 403, 429, 500, 503])(
		"does not call failed credential inspection %s missing",
		(code) => {
			expect(summarizeCredential({ ok: false, code }).state).toBe(
				code === 401 || code === 403 ? "restricted" : "unknown",
			);
		},
	);
	it("shows a personal account Descope never stored as not connected", () => {
		const response = { ok: false, code: 401, error: { errorCode: "E151103" } };
		expect(summarizeCredential(response, Date.now(), true).state).toBe(
			"missing",
		);
		expect(summarizeCredential(response).state).toBe("restricted");
	});
	it("distinguishes absence, expiry and presence without exposing tokens", () => {
		expect(summarizeCredential({ ok: false, code: 404 }).state).toBe("missing");
		expect(summarizeCredential({ ok: true }).state).toBe("unknown");
		expect(
			summarizeCredential({ ok: true, data: { accessToken: "" } }).state,
		).toBe("missing");
		const response = {
			ok: true,
			data: {
				accessToken: "never-return",
				accessTokenExpiry: 100,
				scopes: ["read"],
			},
		};
		expect(summarizeCredential(response, 101000)).toEqual({
			state: "expired",
			expiresAt: 100,
			scopes: ["read"],
		});
		expect(summarizeCredential(response, 99000).state).toBe("present");
		expect(JSON.stringify(summarizeCredential(response))).not.toContain(
			"never-return",
		);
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

describe("credential resolution provider failures", () => {
	it.each([
		{
			lastRefreshError: "secret invalid_grant",
			accessTokenExpiry: "4102444800",
		},
		{ lastRefreshError: "secret invalid_grant", accessToken: "" },
		{ lastRefreshTime: "100", accessTokenExpiry: "200" },
	])(
		"refuses refresh-failed credentials with actionable guidance %j",
		async (metadata) => {
			vi.spyOn(globalThis, "fetch").mockImplementation(
				async () =>
					new Response(
						JSON.stringify({
							token: { accessToken: "opaque", scopes: ["read"], ...metadata },
						}),
						{ headers: { "Content-Type": "application/json" } },
					),
			);
			await expect(
				resolveCredentialChain(
					{
						db: makeTestDb(),
						env: { DESCOPE_PROJECT_ID: "P1", DESCOPE_MANAGEMENT_KEY: "K1" },
					} as never,
					{
						organizationId: "org-1",
						descopeTenantId: "tenant-1",
						providerId: "cloudflare",
						scope: "tenant",
						scopes: ["read"],
					},
				),
			).rejects.toMatchObject({
				code: "UNPROCESSABLE_CONTENT",
				message:
					"Reconnect cloudflare in Admin > Connections (/admin/connections)",
			});
		},
	);

	it("allows an authorized default credential after a restricted labeled lookup", async () => {
		let calls = 0;
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			calls++;
			return new Response(
				JSON.stringify(
					calls === 1
						? { errorCode: "E000", errorDescription: "secret" }
						: { token: { accessToken: "opaque", scopes: [] } },
				),
				{
					status: calls === 1 ? 403 : 200,
					headers: { "Content-Type": "application/json" },
				},
			);
		});
		try {
			await expect(
				resolveCredentialChain(
					{
						db: makeTestDb(),
						env: { DESCOPE_PROJECT_ID: "P1", DESCOPE_MANAGEMENT_KEY: "K1" },
					} as never,
					{
						organizationId: "org-1",
						descopeTenantId: "org_tedix",
						providerId: "cloudflare",
						scope: "tenant",
						label: "primary",
					},
				),
			).resolves.toMatchObject({
				accessToken: "opaque",
				selectedCredential: {
					organizationId: "org-1",
					providerId: "cloudflare",
					scope: "tenant",
				},
			});
			expect(calls).toBeGreaterThan(1);
		} finally {
			spy.mockRestore();
		}
	});

	it("records the actual labeled provider rather than the requested default", async () => {
		const spy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({ token: { accessToken: "opaque" } }));
		try {
			const result = await resolveCredentialChain(
				{
					db: makeTestDb(),
					env: { DESCOPE_PROJECT_ID: "P1", DESCOPE_MANAGEMENT_KEY: "K1" },
				} as never,
				{
					organizationId: "org-1",
					descopeTenantId: "tenant-1",
					providerId: "cloudflare",
					scope: "tenant",
					label: "project",
				},
			);
			expect(result.selectedCredential).toEqual({
				organizationId: "org-1",
				providerId: "cloudflare-project",
				scope: "tenant",
			});
		} finally {
			spy.mockRestore();
		}
	});

	it.each([401, 403, 429, 500])(
		"preserves upstream %s as unavailable rather than missing",
		async (status) => {
			const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
				async () =>
					new Response(
						JSON.stringify({
							errorCode: "E000",
							errorDescription: "secret upstream body",
						}),
						{ status, headers: { "Content-Type": "application/json" } },
					),
			);
			try {
				await expect(
					resolveCredentialChain(
						{
							db: makeTestDb(),
							env: { DESCOPE_PROJECT_ID: "P1", DESCOPE_MANAGEMENT_KEY: "K1" },
						} as never,
						{
							organizationId: "org-1",
							descopeTenantId: "org_tedix",
							providerId: "cloudflare",
							scope: "tenant",
						},
					),
				).rejects.toMatchObject({
					code: "SERVICE_UNAVAILABLE",
					message: expect.stringContaining(`upstream status ${status}`),
					cause: {
						reason: "credential_lookup_unavailable",
						reasonDetail: `tenant_latest:${status}`,
					},
				});
			} finally {
				spy.mockRestore();
			}
		},
	);
	it("asks an organization without a stored token to connect it, not to wait out an outage", async () => {
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ errorCode: "E151103" }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				}),
		);
		const db = Object.assign(makeTestDb(), {
			query: {
				organizations: {
					findFirst: async () => ({ id: "org-1", slug: "acme" }),
				},
			},
		});
		try {
			await expect(
				resolveCredentialChain(
					{
						db,
						env: {
							DESCOPE_PROJECT_ID: "P1",
							DESCOPE_MANAGEMENT_KEY: "K1",
							ENVIRONMENT: "production",
						},
					} as never,
					{
						organizationId: "org-1",
						descopeTenantId: "org_tedix",
						providerId: "cloudflare",
						scope: "tenant",
						scopes: ["read"],
					},
				),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		} finally {
			spy.mockRestore();
		}
	});
	it("asks a person without their own account to connect it, not to wait out an outage", async () => {
		const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ errorCode: "E151103" }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				}),
		);
		const db = Object.assign(makeTestDb(), {
			query: {
				organizations: {
					findFirst: async () => ({ id: "org-1", slug: "acme" }),
				},
			},
		});
		try {
			await expect(
				resolveCredentialChain(
					{
						authType: "user",
						user: { sub: "user-1" },
						db,
						env: {
							DESCOPE_PROJECT_ID: "P1",
							DESCOPE_MANAGEMENT_KEY: "K1",
							ENVIRONMENT: "production",
						},
					} as never,
					{
						organizationId: "org-1",
						descopeTenantId: "org_tedix",
						providerId: "google-gmail",
						scope: "user",
						callerUserId: "user-1",
					},
				),
			).rejects.toMatchObject({
				code: "NOT_FOUND",
				message:
					"Connect Example to use this: https://acme.os.tedix.dev/account/connections?connect=google-gmail",
			});
		} finally {
			spy.mockRestore();
		}
	});
});
