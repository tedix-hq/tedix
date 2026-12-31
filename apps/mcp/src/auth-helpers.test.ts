import { TokenValidationError } from "@tedix/auth/jwt-errors";
import {
	LOCAL_DEMO_TOKEN,
	LOCAL_DEMO_PROJECT_ID,
	LOCAL_DEMO_TENANT_ID,
} from "@tedix/auth/local-demo";
import {
	issueLocalTediToken,
	type LocalTediClaims,
} from "@tedix/auth/local-tedi-token";
import { CAPABILITY_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import { stripServiceBindingMarker } from "@tedix/worker-kit/request-auth";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const validateTokenMock = vi.hoisted(() => vi.fn());

vi.mock("@tedix/auth/jwt", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tedix/auth/jwt")>();
	return { ...actual, validateToken: validateTokenMock };
});

import { resolveAihM2mClientScopeContext } from "./aih-m2m-scope-context";
import { resolveFreshExternalAgentAihAuthority } from "./external-agent-aih-authority";
import { validateAuth } from "./auth-helpers";
import {
	resolveHumanMcpSelection,
	validateHumanMcpSelection,
} from "./human-mcp-grant";
import { requestPhaseTimings } from "./mcp/phase-timings";
import { authenticateExternalAgentSession } from "./request-auth-session";
import { authenticateRequest } from "./request-auth-stage";
import { decideM2mAudiencePolicy } from "./m2m-token-audience";

function apiEnv(fetch: ReturnType<typeof vi.fn>) {
	return {
		API_SERVICE: { fetch },
		GATEWAY_AUTH: { fetch },
	} as unknown as CloudflareEnv;
}

const encodeJwtSegment = (value: object) =>
	btoa(JSON.stringify(value)).replace(/=+$/, "");

describe("multi-organization MCP consent", () => {
	const config = {
		audience: "https://connect.mcp.tedix.dev/mcp",
		mcpServerId: "test-mcp-server",
		multiOrganization: true,
	};
	const payload = {
		iss: "Ptest",
		iat: 1,
		exp: 2,
		aud: config.audience,
		azp: "test-client",
		sub: "user-1",
		dci: "consent-1",
		tedixConsentRevision: "00000000-0000-4000-8000-000000000001",
		token_type: "access_token",
		scope: "openid offline_access mcp:apps.read mcp:work.read",
		tedixSelectedOrganizations: ["org_tedix", "org_sample"],
	};

	it("rejects invalid audiences and consent claims before checking the grant", async () => {
		const fetch = vi.fn();
		const env = apiEnv(fetch);
		for (const claims of [
			{ aud: [payload.azp, payload.iss] },
			{ aud: [config.audience, "Pother"] },
			{ aud: [config.audience, "https://another.example/mcp"] },
			{ aud: "https://another.mcp.tedix.dev/mcp" },
			{ azp: undefined },
			{ tedixConsentRevision: undefined },
			{ tedixSelectedOrganizations: ["org_tedix", "org_tedix"] },
		]) {
			await expect(
				validateHumanMcpSelection({ ...payload, ...claims }, env, config),
			).resolves.toBeNull();
		}
		for (const claims of [
			{ dct: "org_tedix" },
			{ tedixSelectedOrganizations: ["org_tedix"], dct: "other" },
		]) {
			await expect(
				validateHumanMcpSelection({ ...payload, ...claims }, env, {
					...config,
					multiOrganization: false,
				}),
			).resolves.toBeNull();
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	it("rechecks the exact selected organizations on the next request", async () => {
		const fetch = vi.fn(async (request: Request) => {
			const input = (await request.json()) as {
				json?: Record<string, unknown>;
			};
			expect(input.json).toMatchObject({
				mcpServerId: config.mcpServerId,
				clientId: "test-client",
				consentId: "consent-1",
				consentRevision: "00000000-0000-4000-8000-000000000001",
				selectedTenantIds: ["org_tedix", "org_sample"],
				tokenScopes: ["mcp:apps.read", "mcp:work.read"],
			});
			return Response.json({
				json: {
					allowed: true,
					effectiveScopes: ["mcp:apps.read", "mcp:work.read"],
					organizations: [
						{
							organizationId: "id-1",
							descopeTenantId: "org_tedix",
							gatewaySlug: "tedix",
						},
						{
							organizationId: "id-2",
							descopeTenantId: "org_sample",
							gatewaySlug: "sample",
						},
					],
				},
			});
		});
		const env = apiEnv(fetch);
		await expect(
			validateHumanMcpSelection(
				{ ...payload, aud: [payload.azp, "Ptest", config.audience] },
				env,
				config,
			),
		).resolves.toMatchObject({
			organizations: [{ gatewaySlug: "tedix" }, { gatewaySlug: "sample" }],
		});
		fetch.mockResolvedValueOnce(
			Response.json({ json: { allowed: false, organizations: [] } }),
		);
		await expect(
			validateHumanMcpSelection(payload, env, config),
		).resolves.toBeNull();
	});

	it("checks repeat sign-ins live even for a cached read-only tool", async () => {
		const accessTokenDigest = "a".repeat(64);
		const repeat = {
			...payload,
			tedixSelectedOrganizations: undefined,
			tedixConsentRevision: undefined,
		};
		const fetch = vi.fn(async (request: Request) => {
			expect(await request.json()).toMatchObject({
				json: { inheritExistingGrant: true, accessTokenDigest },
			});
			return Response.json({
				json: {
					allowed: true,
					effectiveScopes: ["mcp:apps.read"],
					organizations: [
						{
							organizationId: "id-1",
							descopeTenantId: "org_tedix",
							gatewaySlug: "tedix",
						},
					],
					consentRevision: payload.tedixConsentRevision,
				},
			});
		});
		const env = apiEnv(fetch);
		const options = {
			...config,
			accessTokenDigest,
			waitUntil: () => {},
			isReadOnlyCall: async () => true,
		};
		await expect(
			resolveHumanMcpSelection(repeat, env, options),
		).resolves.toMatchObject({ ok: true });
		fetch.mockResolvedValueOnce(
			Response.json({
				json: { allowed: false, reason: "consent_obsolete", organizations: [] },
			}),
		);
		await expect(
			resolveHumanMcpSelection(repeat, env, options),
		).resolves.toMatchObject({ ok: false, invalidToken: true });
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("checks platform admin live even on a repeated read and bounds the wait", async () => {
		vi.useFakeTimers();
		try {
			const live = Promise.withResolvers<void>();
			const fetch = vi.fn(() => {
				live.resolve();
				return new Promise<Response>(() => {});
			});
			const env = apiEnv(fetch);
			const admin = { ...payload, scope: "platform:admin" };
			const options = {
				...config,
				waitUntil: vi.fn(),
				isReadOnlyCall: async () => true,
				maxBudgetMs: 3750,
			};
			fetch.mockResolvedValueOnce(
				Response.json({
					json: {
						allowed: true,
						effectiveScopes: ["platform:admin"],
						organizations: [
							{
								organizationId: "id-1",
								descopeTenantId: "org_tedix",
								gatewaySlug: "tedix",
							},
						],
					},
				}),
			);
			await expect(
				resolveHumanMcpSelection(admin, env, options),
			).resolves.toMatchObject({ ok: true });
			let settled = false;
			const outcome = resolveHumanMcpSelection(admin, env, options).finally(
				() => (settled = true),
			);
			await live.promise;
			await vi.advanceTimersByTimeAsync(3749);
			expect(settled).toBe(false);
			expect(fetch).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(1);
			await expect(outcome).resolves.toEqual({
				ok: false,
				unavailable: true,
				reason: "grant_check_timeout",
				grantPath: "platform_admin",
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([true, false])(
		"uses a live hedge after a cold API check returns unavailable (allowed=%s)",
		async (allowed) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			try {
				const primary = Promise.withResolvers<Response>();
				const hedge = Promise.withResolvers<Response>();
				const fetch = vi
					.fn()
					.mockReturnValueOnce(primary.promise)
					.mockReturnValueOnce(hedge.promise);
				const outcome = resolveHumanMcpSelection(
					{ ...payload, scope: "platform:admin" },
					apiEnv(fetch),
					{ ...config, waitUntil: vi.fn(), maxBudgetMs: 20_000 },
				);
				// The read cache hashes the request before it reaches the binding.
				while (fetch.mock.calls.length === 0)
					await new Promise((resolve) => setImmediate(resolve));
				await vi.advanceTimersByTimeAsync(2_999);
				expect(fetch).toHaveBeenCalledTimes(1);
				await vi.advanceTimersByTimeAsync(1);
				expect(fetch).toHaveBeenCalledTimes(2);
				primary.resolve(
					Response.json({
						json: {
							allowed: false,
							reason: "provider_unavailable",
							organizations: [],
						},
					}),
				);
				await vi.advanceTimersByTimeAsync(1_000);
				hedge.resolve(
					Response.json({
						json: allowed
							? {
									allowed: true,
									effectiveScopes: ["platform:admin"],
									organizations: [
										{
											organizationId: "id-1",
											descopeTenantId: "org_tedix",
											gatewaySlug: "tedix",
										},
									],
								}
							: { allowed: false, reason: "scope_missing", organizations: [] },
					}),
				);
				await expect(outcome).resolves.toMatchObject(
					allowed
						? { ok: true }
						: { ok: false, unavailable: false, reason: "scope_missing" },
				);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each([
		[
			"provider_consent_missing",
			{ allowed: false, reason: "provider_consent_missing" },
		],
		["selection_mismatch", { organizations: [] }],
		["scope_missing", { effectiveScopes: [] }],
	])("forgets a cached grant after %s", async (reason, deniedFields) => {
		const allowed = {
			allowed: true,
			effectiveScopes: ["mcp:apps.read"],
			organizations: [
				{
					organizationId: "fixture-org",
					descopeTenantId: payload.tedixSelectedOrganizations[0],
					gatewaySlug: "fixture",
				},
			],
		};
		const fetch = vi
			.fn(() => new Promise<Response>(() => {}))
			.mockResolvedValueOnce(Response.json({ json: allowed }))
			.mockResolvedValueOnce(
				Response.json({ json: { ...allowed, ...deniedFields } }),
			);
		const env = apiEnv(fetch);
		const deferred: Promise<unknown>[] = [];
		const resolve = () =>
			resolveHumanMcpSelection({ ...payload, dci: `fixture-${reason}` }, env, {
				...config,
				isReadOnlyCall: async () => true,
				waitUntil: (promise) => deferred.push(promise),
				maxBudgetMs: 500,
			});

		vi.useFakeTimers();
		try {
			await expect(resolve()).resolves.toMatchObject({ ok: true });
			await Promise.all(deferred.splice(0));
			await vi.advanceTimersByTimeAsync(5_000);

			await expect(resolve()).resolves.toMatchObject({ ok: true });
			await Promise.all(deferred.splice(0));

			// A definitive background refusal removes the remembered allow.
			const read = resolve();
			await vi.advanceTimersByTimeAsync(500);
			await expect(read).resolves.toEqual({
				ok: false,
				unavailable: true,
				reason: "grant_check_timeout",
				grantPath: "cache_cold",
			});
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("local demo MCP identity", () => {
	const localEnv = {
		ENVIRONMENT: "development",
		DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
	} as CloudflareEnv;
	it("keeps the verified demo identity and scopes on public ingress", async () => {
		const request = new Request("http://demo-unified.localhost:3000/mcp", {
			headers: {
				Authorization: `bEaReR ${LOCAL_DEMO_TOKEN}`,
				"CF-Connecting-IP": "127.0.0.1",
				"X-Service-Binding": "true",
				"X-Tedix-Kernel": "true",
				"X-Tedix-Acting-User": "fictional-other-member",
				"X-Tedix-Approved-Work-Responder": "fictional-other-member",
				"X-Tedix-Org-Id": "other-org",
				"X-Tedix-Auth-Local-Demo": "true",
				"X-Tedix-Tedi-Scopes": "platform:admin *",
			},
		});
		const result = await validateAuth(
			stripServiceBindingMarker(request),
			localEnv,
		);
		expect(result).toMatchObject({
			type: "oauth",
			userId: "local-demo-owner",
			organizationId: LOCAL_DEMO_TENANT_ID,
			scopes: [...CAPABILITY_SCOPES],
		});
		expect(result).not.toHaveProperty("kernel");
		expect(result).not.toHaveProperty("approvedWorkResponderUserId");
	});

	it("accepts a tedi's local credential only in that local copy and for that app", async () => {
		const hostname = "demo-unified.mcp.localhost";
		const tediEnv = { ...localEnv, TEDIX_LOCAL_TEDI_KEY: "key-of-this-start" };
		const { token } = await issueLocalTediToken(tediEnv, {
			tediId: "tedi-1",
			scopes: ["mcp:apps.read", "mcp:apps.write"],
			audience: `https://${hostname}/mcp`,
		});
		const check = (
			env: object = tediEnv,
			url = "http://localhost:3000/mcp",
			host = hostname,
		) =>
			validateAuth(
				new Request(url, { headers: { Authorization: `Bearer ${token}` } }),
				env as CloudflareEnv,
				{ hostname: host, expectedAudience: `https://${host}/mcp` },
			);

		const accepted = await check();
		expect(accepted).toMatchObject({ localTedi: { tediId: "tedi-1" } });
		expect(accepted).not.toHaveProperty("userId");
		const { localTedi } = accepted as { localTedi: LocalTediClaims };
		// The tedi's live profile still decides what the credential can do.
		await expect(
			resolveAihM2mClientScopeContext(tediEnv as never, {}, "local-server", {
				localTedi,
				resolveTediProfileScopes: async () => ["mcp:apps.read"],
			}),
		).resolves.toMatchObject({ tediId: "tedi-1", scopes: ["mcp:apps.read"] });

		for (const refused of [
			check({ ...tediEnv, ENVIRONMENT: "production" }),
			check({ ...tediEnv, DESCOPE_PROJECT_ID: "Preal" }),
			check({ ...tediEnv, TEDIX_LOCAL_TEDI_KEY: "key-of-another-start" }),
			check(localEnv),
			check(tediEnv, "https://demo-unified.mcp.tedix.dev/mcp"),
			check(tediEnv, undefined, "other-app.mcp.localhost"),
		])
			expect(await refused).toMatchObject({ status: 401 });
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	validateTokenMock.mockReset();
});

describe("validateAuth audience enforcement", () => {
	const expectedAudience = "https://customer.mcp.example/mcp";
	const request = new Request("https://reference.mcp.tedix.dev/mcp", {
		headers: { Authorization: "Bearer eyJ.test.token" },
	});
	const env = {
		DESCOPE_PROJECT_ID: "project-id",
	} as unknown as CloudflareEnv;

	it("challenges malformed authorization without sending it to the JWT verifier", async () => {
		for (const authorization of ["Basic eyJ.test.token", "Bearer"]) {
			const result = await validateAuth(
				new Request(request.url, { headers: { Authorization: authorization } }),
				env,
				{ hostname: "reference.mcp.tedix.dev" },
			);
			expect(result).toMatchObject({ status: 401 });
			expect((result as Response).headers.get("WWW-Authenticate")).toContain(
				'Bearer resource_metadata="https://reference.mcp.tedix.dev/.well-known/oauth-protected-resource", error="invalid_request"',
			);
		}
		expect(validateTokenMock).not.toHaveBeenCalled();
	});

	it("logs a fixed client label without copying request header values", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		validateTokenMock.mockRejectedValue(new Error("private-verifier-error"));
		const headers = new Headers(request.headers);
		headers.set("x-tedix-component", "private-component");
		headers.set("user-agent", "codex/1.0 private-agent");
		headers.set("x-tedix-cli-version", "private-version");
		await validateAuth(new Request(request.url, { headers }), env);
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "jwt.validation_failed",
				client: "codex",
				reason: "unknown",
			}),
		);
		expect(JSON.stringify(warn.mock.calls)).not.toMatch(
			/private-|eyJ\.test\.token/,
		);
	});

	it("rejects a token that the validator reports for an unrelated audience", async () => {
		validateTokenMock.mockRejectedValue(
			new TokenValidationError("Audience mismatch", "CLAIM_VALIDATION_FAILED"),
		);

		const result = await validateAuth(request, env, { expectedAudience });
		expect(validateTokenMock).toHaveBeenCalledWith(
			"eyJ.test.token",
			expect.objectContaining({ audience: expectedAudience }),
		);
		expect(result).toMatchObject({ status: 401 });
		expect((result as Response).headers.get("WWW-Authenticate")).toContain(
			'error="invalid_token"',
		);
	});

	it("rejects per-server AIH client credentials and defers the audience check for current credentials", async () => {
		const bearer = (iss: string) => {
			const token = [
				encodeJwtSegment({ alg: "RS256" }),
				encodeJwtSegment({
					iss,
					aud: expectedAudience,
					azp: "client-1",
					sub: "TPAclient1",
				}),
				"sig",
			].join(".");
			return new Request(request.url, {
				headers: { Authorization: `Bearer ${token}` },
			});
		};
		validateTokenMock.mockResolvedValue({ sub: "TPAclient1", azp: "client-1" });
		const options = { expectedAudience, mcpServerId: "RS1" };
		const legacy = await validateAuth(
			bearer("https://api.descope.com/v1/apps/agentic/project-id/RS1"),
			env,
			options,
		);
		expect(legacy).toMatchObject({ status: 401 });
		expect(validateTokenMock).not.toHaveBeenCalled();

		const current = await validateAuth(
			bearer("https://api.descope.com/project-id"),
			env,
			options,
		);
		expect(validateTokenMock.mock.calls[0]?.[1]).toMatchObject({
			audience: undefined,
		});
		expect(current).toMatchObject({
			type: "oauth",
			m2mAudience: { outcome: "missing" },
		});
	});

	it("ignores browser scope assertions on public ingress", async () => {
		validateTokenMock.mockResolvedValue({
			sub: "user-1",
			dct: "T-org-1",
			iss: "https://api.descope.com/project-id",
			aud: "project-id",
			iat: 1,
			exp: 2,
		});
		const request = new Request("https://reference.mcp.tedix.dev/mcp", {
			headers: {
				Authorization: "Bearer eyJ.browser.session",
				"X-Service-Binding": "true",
				"X-Tedix-Browser-Bridge": "true",
				"X-Tedix-Browser-Scopes": "mcp:apps.read",
				"CF-Connecting-IP": "192.0.2.1",
			},
		});

		await expect(
			validateAuth(stripServiceBindingMarker(request), env),
		).resolves.toMatchObject({
			type: "oauth",
			scopes: undefined,
		});
	});
});

describe("expired MCP token", () => {
	it("is refused before the app is resolved or the signature is checked", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const apiFetch = vi.fn();
		const env = {
			DESCOPE_PROJECT_ID: "project-id",
			API_SERVICE: { fetch: apiFetch },
		} as unknown as CloudflareEnv;
		const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
		const token = `${encodeJwtSegment({ alg: "RS256" })}.${encodeJwtSegment({
			sub: "user-1",
			exp: Math.floor(Date.now() / 1000) - 3600,
		})}.signature`;
		const url = new URL("https://connect.mcp.tedix.dev/mcp");

		const result = await authenticateRequest(
			new Request(url, {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
			}),
			url,
			url.hostname,
			env,
			ctx,
			requestPhaseTimings(ctx),
			performance.now(),
		);

		expect(result).toMatchObject({ status: 401 });
		expect((result as Response).headers.get("WWW-Authenticate")).toContain(
			"invalid_token",
		);
		expect((result as Response).headers.get("X-Tedix-Auth-Reason")).toBe(
			"token_expired",
		);
		expect(apiFetch).not.toHaveBeenCalled();
		expect(validateTokenMock).not.toHaveBeenCalled();
	});
});

describe("decideM2mAudiencePolicy", () => {
	const now = new Date("2026-11-01T00:00:00Z");
	const policy = {
		revision: 3,
		enforce: [
			{ clientId: "proven-client", verifiedAt: "2026-10-26T00:00:00Z" },
		],
		auditRetiresAt: "2026-12-01T00:00:00Z",
	};

	it("rejects an enforced client whose token does not name this server", () => {
		for (const [outcome, reject] of [
			["mismatch", true],
			["missing", true],
			["match", false],
		] as const) {
			expect(
				decideM2mAudiencePolicy({
					policy,
					outcome,
					resolvedClientId: "proven-client",
					now,
				}),
			).toMatchObject({ reject });
		}
	});
});

describe("validateAuth service-binding kernel marker", () => {
	const env = {} as unknown as CloudflareEnv;

	it("ignores the marker on non-service-binding requests (spoof attempt from outside)", async () => {
		const request = new Request("https://tedix.mcp.tedix.dev/mcp", {
			method: "POST",
			headers: {
				"X-Service-Binding": "true",
				"CF-Connecting-IP": "203.0.113.7",
				"X-Tedix-Kernel": "true",
				"X-Tedix-Acting-User": "user-123",
				"X-Tedix-Approved-Work-Responder": "approver-sub",
			},
		});

		const result = await validateAuth(stripServiceBindingMarker(request), env);
		expect(result).toBeNull();
	});
});

describe("resolveAihM2mClientScopeContext", () => {
	function registrationEnv(fetch: ReturnType<typeof vi.fn>) {
		return { ...apiEnv(fetch), DESCOPE_PROJECT_ID: "project-id" };
	}

	it("skips machine registration for a repeat human consent, but still looks up a machine subject", async () => {
		const fetch = vi.fn(async () => Response.json({ json: { clients: [] } }));
		const env = registrationEnv(fetch);
		const consent = {
			token_type: "access_token",
			dci: "consent",
			azp: "client",
		};
		await expect(
			resolveAihM2mClientScopeContext(
				env,
				{ ...consent, sub: "Ufixture" },
				"server",
			),
		).resolves.toBeNull();
		expect(fetch).not.toHaveBeenCalled();
		await resolveAihM2mClientScopeContext(
			env,
			{ ...consent, sub: "TPAfixture" },
			"server",
		);
		expect(fetch).toHaveBeenCalledOnce();
	});

	it("rejects an external client that also claims tedi identity", async () => {
		const client = {
			id: "mixed-client-record",
			clientId: "mixed-client",
			scopes: ["platform:admin"],
			tags: [
				"external-agent",
				"external-agent-org:00000000-0000-4000-8000-000000000001",
				"external-agent-principal:00000000-0000-4000-8000-000000000002",
				"external-agent-session:00000000-0000-4000-8000-000000000003",
				"tedi:tedi-1",
			],
		};
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(Response.json({ json: { clients: [client] } }));
		await expect(
			resolveAihM2mClientScopeContext(
				registrationEnv(fetch),
				{ sub: client.id, client_id: client.clientId },
				"mixed-server",
			),
		).resolves.toBeNull();
		expect(fetch).toHaveBeenCalled();
	});

	it("bounds a stale-broad tedi registration to the live profile and its own server", async () => {
		const registeredServerId = "server-registered";
		const client = {
			id: "client-record",
			clientId: "client",
			scopes: ["mcp:memory", "connections.execute", "platform:admin"],
			tags: ["tedi:tedi-1"],
		};
		const fetch = vi.fn(async (request: Request) => {
			const { json } = (await request.json()) as {
				json: { mcpServerId: string };
			};
			expect(request.headers.get("X-Tedix-Tedi-Scopes")).toBe("platform:admin");
			const clients = json.mcpServerId === registeredServerId ? [client] : [];
			return Response.json({ json: { clients } });
		});
		const env = registrationEnv(fetch);
		const payload = { sub: client.id, client_id: client.clientId };
		const options = {
			resolveTediProfileScopes: async (tediId: string) => {
				expect(tediId).toBe("tedi-1");
				return ["mcp:memory", "connections.read"];
			},
		};

		await expect(
			resolveAihM2mClientScopeContext(
				env,
				payload,
				registeredServerId,
				options,
			),
		).resolves.toMatchObject({ scopes: ["mcp:memory"] });
		await expect(
			resolveAihM2mClientScopeContext(env, payload, "other-server", options),
		).resolves.toBeNull();
	});
});

describe("resolveFreshExternalAgentAihAuthority", () => {
	const identity = {
		organizationId: "00000000-0000-4000-8000-000000000001",
		principalId: "00000000-0000-4000-8000-000000000002",
		sessionId: "00000000-0000-4000-8000-000000000003",
		clientRecordId: "record",
		clientId: "client",
		mcpServerId: "server",
	};

	it("propagates a 503 from the provider client search", async () => {
		const fetch = vi.fn(async () => new Response(null, { status: 503 }));
		await expect(
			resolveFreshExternalAgentAihAuthority(apiEnv(fetch), identity),
		).rejects.toMatchObject({
			path: "descopeAih/searchMcpClients",
			status: 503,
		});
	});

	it("propagates a session lookup timeout", async () => {
		const timeout = new DOMException(
			"Session lookup timed out",
			"TimeoutError",
		);
		const fetch = vi.fn().mockRejectedValue(timeout);
		await expect(
			resolveFreshExternalAgentAihAuthority(apiEnv(fetch), {
				...identity,
				clientRecordId: "session:credential",
				clientId: `external-agent:${identity.principalId}`,
			}),
		).rejects.toBe(timeout);
	});

	it("recovers from a 503 on the session read but does not retry a revoked session", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(
				Response.json({
					json: {
						principal: {
							id: identity.principalId,
							credentialBindingType: "aih_m2m",
							metadata: {
								allowedScopes: ["mcp:work.read", "mcp:work.write"],
							},
							organizationId: identity.organizationId,
						},
						session: { id: identity.sessionId },
						credentialScopes: ["mcp:work.read"],
					},
				}),
			)
			.mockResolvedValueOnce(new Response(null, { status: 404 }));
		const env = apiEnv(fetch);
		const resolve = () =>
			resolveFreshExternalAgentAihAuthority(env, {
				...identity,
				clientRecordId: "session:credential",
				clientId: `external-agent:${identity.principalId}`,
			});
		await expect(resolve()).resolves.toEqual({ scopes: ["mcp:work.read"] });
		await expect(resolve()).resolves.toBeNull();
		expect(fetch).toHaveBeenCalledTimes(3);
		vi.useFakeTimers({ toFake: ["performance"] });
		try {
			fetch.mockImplementationOnce(async () => {
				vi.advanceTimersByTime(3_600);
				return new Response(null, { status: 503 });
			});
			await expect(resolve()).rejects.toMatchObject({ status: 503 });
			expect(fetch).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses an exhausted session lookup without calling the API and still serves cached answers", async () => {
		const fetch = vi.fn(async () =>
			Response.json({
				json: {
					principal: {
						id: identity.principalId,
						credentialBindingType: "aih_m2m",
						metadata: {
							allowedScopes: ["mcp:work.read", "mcp:work.write"],
						},
						organizationId: identity.organizationId,
					},
					session: { id: identity.sessionId },
					credentialScopes: ["mcp:work.read"],
				},
			}),
		);
		const authenticate = (elapsed: number, alreadyRefused = false) => {
			const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
			const phaseTimings = requestPhaseTimings(
				ctx,
				performance.now() - elapsed,
			);
			phaseTimings.armPreToolDeadline(4_000);
			if (alreadyRefused) phaseTimings.refuseBeforeTool();
			return authenticateExternalAgentSession({
				headers: new Headers(),
				env: apiEnv(fetch),
				ctx,
				earlyResolvedApp: null,
				clientRecordId: "session:fixture-deadline",
				scopes: [],
				externalAgentIdentity: identity,
				mcpServerId: undefined,
				isFederatedWorkload: false,
				includeTenantPolicyPresence: false,
				phaseTimings,
				markAuth: () => {},
			});
		};
		// The deadline refused this call before its session check began, so it
		// is not a session failure.
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const late = await authenticate(16_000, true);
		expect(await (late as Response).json()).toMatchObject({
			error: "gateway_pre_tool_deadline",
		});
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
		const refusal = await authenticate(12_000);
		expect(refusal).toMatchObject({ status: 503 });
		expect(await (refusal as Response).json()).toMatchObject({
			error: "external_agent_validation_unavailable",
		});
		expect(fetch).not.toHaveBeenCalled();
		await expect(authenticate(5_000)).resolves.toBeNull();
		await expect(authenticate(12_000)).resolves.toBeNull();
		await expect(authenticate(16_000, true)).resolves.toBeNull();
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("answers a stalled live session check from a second API request", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		try {
			const fetch = vi
				.fn(() => new Promise<Response>(() => {}))
				.mockImplementationOnce(() => new Promise<Response>(() => {}))
				.mockResolvedValueOnce(
					Response.json({
						json: {
							principal: {
								id: identity.principalId,
								credentialBindingType: "aih_m2m",
								metadata: {
									allowedScopes: ["mcp:work.read", "mcp:work.write"],
								},
								organizationId: identity.organizationId,
							},
							session: { id: identity.sessionId },
							credentialScopes: ["mcp:work.read"],
						},
					}),
				);
			const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
			const outcome = authenticateExternalAgentSession({
				headers: new Headers(),
				env: apiEnv(fetch),
				ctx,
				earlyResolvedApp: null,
				clientRecordId: "session:fixture-hedge",
				scopes: [],
				externalAgentIdentity: identity,
				mcpServerId: undefined,
				isFederatedWorkload: false,
				includeTenantPolicyPresence: false,
				phaseTimings: requestPhaseTimings(ctx),
				markAuth: () => {},
			});
			while (fetch.mock.calls.length === 0)
				await new Promise((resolve) => setImmediate(resolve));
			await vi.advanceTimersByTimeAsync(2_999);
			expect(fetch).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			await expect(outcome).resolves.toBeNull();
			expect(fetch).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rechecks provider registration and session on every call and fails closed", async () => {
		let scopes = ["connections.execute"];
		let recordId = identity.clientRecordId;
		let sessionActive = true;
		let sessionId = identity.sessionId;
		const fetch = vi.fn(async (request: Request) => {
			if (request.url.includes("searchMcpClients")) {
				return Response.json({
					json: {
						clients: [
							{
								id: recordId,
								clientId: identity.clientId,
								scopes,
								tags: [
									"external-agent",
									`external-agent-org:${identity.organizationId}`,
									`external-agent-principal:${identity.principalId}`,
									`external-agent-session:${identity.sessionId}`,
								],
							},
						],
					},
				});
			}
			expect(request.headers.get("X-Service-Binding")).toBe("true");
			expect(request.headers.has("X-Tedix-Org-Id")).toBe(false);
			expect(await request.json()).toMatchObject({
				json: { organizationId: identity.organizationId },
			});
			if (!sessionActive) return new Response(null, { status: 404 });
			return Response.json({
				json: {
					principal: {
						id: identity.principalId,
						credentialBindingType: "aih_m2m",
						metadata: {
							allowedScopes: ["connections.execute"],
						},
						organizationId: identity.organizationId,
					},
					session: { id: sessionId },
				},
			});
		});
		const env = apiEnv(fetch);
		const resolve = () => resolveFreshExternalAgentAihAuthority(env, identity);
		await expect(resolve()).resolves.toEqual({
			scopes: ["connections.execute"],
		});
		scopes = [];
		await expect(resolve()).resolves.toEqual({ scopes: [] });
		recordId = "different";
		await expect(resolve()).resolves.toBeNull();
		recordId = identity.clientRecordId;
		sessionId = "different";
		await expect(resolve()).resolves.toBeNull();
		sessionId = identity.sessionId;
		sessionActive = false;
		await expect(resolve()).resolves.toBeNull();
	});
});

describe("federated workload session auth", () => {
	const payload = {
		sub: "workload",
		azp: "shared-client",
		tedixWorkloadFederation: true,
		scope: "mcp:work.read mcp:apps.read",
		iss: "Ptest",
		exp: 9999999999,
	};
	it("requires the bearer and never downgrades to registered client auth", async () => {
		const fetch = vi.fn();
		const env = { ...apiEnv(fetch), DESCOPE_PROJECT_ID: "Ptest" };
		await expect(
			resolveAihM2mClientScopeContext(env, payload, "resource"),
		).rejects.toThrow("Missing federated bearer binding");
		expect(fetch).not.toHaveBeenCalled();
	});
});
