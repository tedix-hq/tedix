import { TokenValidationError } from "@tedix/auth/jwt";
import {
	LOCAL_DEMO_TOKEN,
	LOCAL_DEMO_PROJECT_ID,
	LOCAL_DEMO_TENANT_ID,
} from "@tedix/auth/local-demo";
import { CAPABILITY_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import { stripServiceBindingMarker } from "@tedix/worker-kit/request-auth";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const validateTokenMock = vi.hoisted(() => vi.fn());

vi.mock("@tedix/auth/jwt", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tedix/auth/jwt")>();
	return { ...actual, validateToken: validateTokenMock };
});

import {
	intersectScopes,
	resolveAihM2mClientScopeContext,
	resolveAihM2mTediOrganizationId,
} from "./aih-m2m-scope-context";
import { resolveFreshExternalAgentAihAuthority } from "./external-agent-aih-authority";
import { validateAuth } from "./auth-helpers";
import {
	resolveHumanMcpSelection,
	validateHumanMcpSelection,
} from "./human-mcp-grant";
import { requestPhaseTimings } from "./mcp/phase-timings";
import { authenticateRequest } from "./request-auth-stage";
import { decideM2mAudiencePolicy } from "./m2m-token-audience";

const originalFetch = globalThis.fetch;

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

	it("requires signed revision, exact single selection and matching tenant for human resources", async () => {
		const fetch = vi.fn();
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		const singleConfig = { ...config, multiOrganization: false };
		for (const token of [
			{ ...payload, tedixConsentRevision: undefined },
			{ ...payload, dct: "org_tedix" },
			{ ...payload, tedixSelectedOrganizations: ["org_tedix"], dct: "other" },
		]) {
			expect(
				await validateHumanMcpSelection(token, env, singleConfig),
			).toBeNull();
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
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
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
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("gives a live check the caller's longer budget, then answers a retryable timeout", async () => {
		vi.useFakeTimers();
		try {
			const fetch = vi.fn(() => new Promise<Response>(() => {}));
			const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
			let settled = false;
			const outcome = resolveHumanMcpSelection(payload, env, {
				...config,
				maxBudgetMs: 500,
				liveCheckBudgetMs: () => 2000,
			}).finally(() => (settled = true));
			await vi.advanceTimersByTimeAsync(500);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1500);
			await expect(outcome).resolves.toEqual({
				ok: false,
				unavailable: true,
				reason: "grant_check_timeout",
				grantPath: "no_background_context",
			});
		} finally {
			vi.useRealTimers();
		}
	});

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
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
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
			expect(deferred).toHaveLength(1);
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

	it("rejects wrong audience, missing client, duplicate tenants before API access", async () => {
		const fetch = vi.fn();
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		for (const bad of [
			{ aud: [payload.azp, payload.iss] },
			{ aud: [config.audience, "Pother"] },
			{ aud: [config.audience, "https://another.example/mcp"] },
			{ aud: "https://another.mcp.tedix.dev/mcp" },
			{ azp: undefined },
			{ tedixConsentRevision: undefined },
			{ tedixSelectedOrganizations: ["org_tedix", "org_tedix"] },
		]) {
			await expect(
				validateHumanMcpSelection({ ...payload, ...bad }, env, config),
			).resolves.toBeNull();
		}
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("local demo MCP identity", () => {
	const localEnv = {
		ENVIRONMENT: "development",
		DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
	} as CloudflareEnv;
	const request = (
		url = "http://demo-unified.localhost:3000/mcp",
		token = LOCAL_DEMO_TOKEN,
	) => new Request(url, { headers: { Authorization: `Bearer ${token}` } });
	it("ignores forged acting-user and approved-responder claims on authenticated public ingress", async () => {
		const publicRequest = request();
		publicRequest.headers.set("X-Service-Binding", "true");
		publicRequest.headers.set("X-Tedix-Kernel", "true");
		publicRequest.headers.set("X-Tedix-Acting-User", "fictional-other-member");
		publicRequest.headers.set(
			"X-Tedix-Approved-Work-Responder",
			"fictional-other-member",
		);
		const result = await validateAuth(
			stripServiceBindingMarker(publicRequest),
			localEnv,
		);
		expect(result).toMatchObject({ type: "oauth", userId: "local-demo-owner" });
		expect(result).not.toHaveProperty("kernel");
		expect(result).not.toHaveProperty("approvedWorkResponderUserId");
	});
	it("ignores forged tenant and scope headers from an external local client", async () => {
		const req = request();
		req.headers.set("CF-Connecting-IP", "127.0.0.1");
		req.headers.set("X-Service-Binding", "true");
		req.headers.set("X-Tedix-Org-Id", "other-org");
		req.headers.set("X-Tedix-Auth-Local-Demo", "true");
		req.headers.set("X-Tedix-Tedi-Scopes", "platform:admin *");
		const result = await validateAuth(stripServiceBindingMarker(req), localEnv);
		expect(result).toMatchObject({
			type: "oauth",
			organizationId: LOCAL_DEMO_TENANT_ID,
			scopes: [...CAPABILITY_SCOPES],
		});
	});
});

function envWithClients(clients: unknown[]) {
	const fetch = vi.fn(async (request: Request) => {
		expect(request.headers.get("X-Tedix-Tedi-Scopes")).toBe("platform:admin");
		return new Response(JSON.stringify({ json: { clients } }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	});
	return {
		DESCOPE_PROJECT_ID: `project-${crypto.randomUUID()}`,
		API_SERVICE: { fetch },
	} as unknown as CloudflareEnv & { API_SERVICE: { fetch: typeof fetch } };
}

afterEach(() => {
	Object.defineProperty(globalThis, "fetch", {
		value: originalFetch,
		configurable: true,
		writable: true,
	});
	vi.restoreAllMocks();
	validateTokenMock.mockReset();
});

describe("resolveAihM2mTediOrganizationId", () => {
	it("fails closed instead of accepting the M2M JWT tenant as customer authority", () => {
		expect(resolveAihM2mTediOrganizationId({})).toBeNull();
	});
});

describe("validateAuth audience enforcement", () => {
	const expectedAudience = "https://customer.mcp.example/mcp";
	const request = new Request("https://reference.mcp.tedix.dev/mcp", {
		headers: { Authorization: "Bearer eyJ.test.token" },
	});
	const env = {
		DESCOPE_PROJECT_ID: "project-id",
	} as unknown as CloudflareEnv;

	it("logs bounded failure reasons without token or error details", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const malformed = Object.assign(new Error("secret token"), {
			name: "JWTInvalid",
		});
		for (const [error, reason] of [
			[new TokenValidationError("expired", "TOKEN_EXPIRED"), "expired"],
			[
				new TokenValidationError(
					"audience mismatch",
					"CLAIM_VALIDATION_FAILED",
				),
				"audience",
			],
			[
				new TokenValidationError("issuer mismatch", "CLAIM_VALIDATION_FAILED"),
				"issuer",
			],
			[
				new TokenValidationError("bad signature", "SIGNATURE_INVALID"),
				"signature",
			],
			[
				new TokenValidationError("bad token", "VALIDATION_FAILED", malformed),
				"malformed",
			],
			[new Error("secret token"), "unknown"],
		] as const) {
			validateTokenMock.mockRejectedValueOnce(error);
			await validateAuth(request, env, { expectedAudience });
			const event = warn.mock.calls.at(-1)?.[0];
			expect(event).toMatchObject({
				event: "jwt.validation_failed",
				reason,
				client: "unknown",
			});
			expect(JSON.stringify(event)).not.toContain("secret token");
			expect(JSON.stringify(event)).not.toContain("eyJ.test.token");
		}
	});

	it("logs a fixed client label without copying request header values", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		validateTokenMock.mockRejectedValue(
			new TokenValidationError("expired", "TOKEN_EXPIRED"),
		);
		for (const [component, userAgent, client] of [
			["machine-tools", "Bun/1.0", "machine-tools"],
			["hook:private-value", "Bun/1.0", "cli-hook"],
			["private-value", "codex/1.0 private-value", "codex"],
			["private-value", "private-value", "unknown"],
		] as const) {
			const headers = new Headers(request.headers);
			headers.set("x-tedix-component", component);
			headers.set("user-agent", userAgent);
			headers.set(
				"x-tedix-cli-version",
				component === "machine-tools" ? "1.2.3+abcdef012" : "private-value",
			);
			await validateAuth(new Request(request.url, { headers }), env, {
				expectedAudience,
			});
			const event = warn.mock.calls.at(-1)?.[0];
			expect(event).toMatchObject({ event: "jwt.validation_failed", client });
			expect(event?.cliVersion).toBe(
				component === "machine-tools" ? "1.2.3+abcdef012" : undefined,
			);
			expect(JSON.stringify(event)).not.toContain("private-value");
		}
	});

	it("rejects a token that the validator reports for an unrelated audience", async () => {
		validateTokenMock.mockRejectedValue(
			new TokenValidationError("Audience mismatch", "CLAIM_VALIDATION_FAILED"),
		);

		const result = await validateAuth(request, env, { expectedAudience });
		expect(result).toBeInstanceOf(Response);
		expect((result as Response).status).toBe(401);
	});

	it("rejects per-server AIH client credentials and defers the audience check for current credentials", async () => {
		const bearer = (iss: string) => {
			const segment = (value: object) =>
				btoa(JSON.stringify(value)).replace(/=+$/, "");
			const token = [
				segment({ alg: "none" }),
				segment({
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
		expect(legacy).toBeInstanceOf(Response);
		expect((legacy as Response).status).toBe(401);
		expect(validateTokenMock).not.toHaveBeenCalled();

		const current = await validateAuth(
			bearer("https://api.descope.com/project-id"),
			env,
			options,
		);
		expect(validateTokenMock.mock.calls[0]?.[1]).toMatchObject({
			audience: undefined,
		});
		expect(current).toHaveProperty("m2mAudience.outcome");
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
		const encode = (value: object) =>
			btoa(JSON.stringify(value)).replace(/=+$/, "");
		const token = `${encode({ alg: "RS256" })}.${encode({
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

		expect(result).toBeInstanceOf(Response);
		expect((result as Response).status).toBe(401);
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
		for (const outcome of ["mismatch", "missing"] as const)
			expect(
				decideM2mAudiencePolicy({
					policy,
					outcome,
					resolvedClientId: "proven-client",
					now,
				}),
			).toEqual({ mode: "enforce", reject: true, revision: 3 });
		expect(
			decideM2mAudiencePolicy({
				policy,
				outcome: "match",
				resolvedClientId: "proven-client",
				now,
			}),
		).toEqual({ mode: "enforce", reject: false, revision: 3 });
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

		// Public ingress strips the binding marker, so the service-binding
		// branch is not taken. No Authorization header → not authenticated at
		// all; the kernel marker is dead.
		const result = await validateAuth(stripServiceBindingMarker(request), env);
		expect(result).toBeNull();
	});
});

describe("resolveAihM2mClientScopeContext", () => {
	it("rejects an external client that also claims tedi identity", async () => {
		const env = envWithClients([
			{
				id: "mixed-client-record",
				clientId: "mixed-client",
				scopes: ["platform:admin"],
				tags: [
					"external-agent",
					"external-agent-org:00000000-0000-4000-8000-000000000001",
					"external-agent-principal:00000000-0000-4000-8000-000000000002",
					"external-agent-session:00000000-0000-4000-8000-000000000003",
					"tedi:00000000-0000-4000-8000-000000000004",
				],
			},
		]);
		expect(
			await resolveAihM2mClientScopeContext(
				env,
				{ sub: "mixed-client-record", client_id: "mixed-client" },
				`mixed-server-${crypto.randomUUID()}`,
			),
		).toBeNull();
	});

	// Defense in depth (audit CC-2): a client-credentials token bypasses Descope
	// policies, so the registered client's baked scopes are its only Descope-side
	// boundary. If a capability DOWNGRADE has not yet propagated to the client
	// registration, the baked scopes are stale-broad. Bounding them to the live
	// D1 profile at request time ensures the resolved context can never advertise
	// more than the tedi's current profile.
	it("bounds a stale-broad tedi client's scopes to the live D1 profile", async () => {
		const env = envWithClients([
			{
				id: "client-record-dg",
				clientId: "client-dg",
				name: "tedi:cto (M2M)",
				// Baked at the old, broader profile (includes platform:admin/mcp:settings).
				scopes: ["mcp:memory", "mcp:settings", "platform:admin"],
				tags: ["tedi:tedi-dg", "app:tedix-unified"],
			},
		]);

		const result = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-dg", client_id: "client-dg" },
			"server-dg",
			{
				// Live profile was downgraded to just mcp:memory.
				resolveTediProfileScopes: async (tediId) => {
					expect(tediId).toBe("tedi-dg");
					return ["mcp:memory"];
				},
			},
		);

		// Intersection: only the scope present in both survives.
		expect(result?.scopes).toEqual(["mcp:memory"]);
		expect(result?.tediId).toBe("tedi-dg");
		expect(result?.tediProfileScopes).toEqual(["mcp:memory"]);
	});

	// Cross-server isolation regression: an AIH M2M client is registered under
	// exactly one mcpServerId. A client registered under server A must not be
	// honored when its credential is presented against server B — the per-server
	// Descope search that backs the lookup never returns another server's client.
	it("rejects a client registered under a DIFFERENT mcpServerId (cross-server isolation)", async () => {
		const registeredServerId = "server-registered";
		const clientRecord = {
			id: "client-record-xserver",
			clientId: "client-xserver",
			name: "tedi:cto (M2M)",
			scopes: ["platform:admin"],
			tags: ["tedi:tedi-xserver", "app:tedix-unified"],
		};
		// The mock models Descope's per-server search: it only returns the client
		// when the searched mcpServerId is the one the client was registered under.
		const fetch = vi.fn(async (request: Request) => {
			const body = await request.clone().text();
			const clients = body.includes(registeredServerId) ? [clientRecord] : [];
			return new Response(JSON.stringify({ json: { clients } }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});
		const env = {
			DESCOPE_PROJECT_ID: `project-${crypto.randomUUID()}`,
			API_SERVICE: { fetch },
		} as unknown as CloudflareEnv & { API_SERVICE: { fetch: typeof fetch } };

		// Presented against its own server → resolved.
		const sameServer = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-xserver", client_id: "client-xserver" },
			registeredServerId,
		);
		expect(sameServer?.clientRecordId).toBe("client-record-xserver");

		// Presented against a different server → rejected (no match).
		const otherServer = await resolveAihM2mClientScopeContext(
			env,
			{ sub: "client-record-xserver", client_id: "client-xserver" },
			"server-attacker",
		);
		expect(otherServer).toBeNull();
	});
});

describe("intersectScopes", () => {
	it("does not turn read or admin profile authority into execution authority", () => {
		expect(
			intersectScopes(["connections.execute"], ["connections.read"]),
		).toEqual([]);
		expect(
			intersectScopes(["connections.read"], ["connections.admin"]),
		).toEqual([]);
		expect(
			intersectScopes(["connections.admin"], ["connections.execute"]),
		).toEqual([]);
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
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;

		await expect(
			resolveFreshExternalAgentAihAuthority(env, identity),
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
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;

		await expect(
			resolveFreshExternalAgentAihAuthority(env, {
				...identity,
				clientRecordId: "session:credential",
				clientId: `external-agent:${identity.principalId}`,
			}),
		).rejects.toBe(timeout);
	});

	it("rechecks provider registration and session on every call and fails closed", async () => {
		let scopes = ["connections.execute"];
		let recordId = identity.clientRecordId;
		let sessionActive = true;
		let sessionId = identity.sessionId;
		const fetch = vi.fn(async (request: Request) => {
			const isClientSearch = request.url.includes("searchMcpClients");
			const inactiveSession = !isClientSearch && !sessionActive;
			const body = isClientSearch
				? {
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
					}
				: inactiveSession
					? {
							defined: false,
							code: "NOT_FOUND",
							status: 404,
							message: "Active external-agent session not found",
						}
					: {
							principal: {
								id: identity.principalId,
								organizationId: identity.organizationId,
								metadata: {},
							},
							session: { id: sessionId },
						};
			return new Response(JSON.stringify({ json: body }), {
				headers: { "Content-Type": "application/json" },
				status: inactiveSession ? 404 : 200,
			});
		});
		const env = { API_SERVICE: { fetch } } as unknown as CloudflareEnv;
		expect(await resolveFreshExternalAgentAihAuthority(env, identity)).toEqual({
			scopes: ["connections.execute"],
		});
		scopes = [];
		expect(await resolveFreshExternalAgentAihAuthority(env, identity)).toEqual({
			scopes: [],
		});
		recordId = "different";
		expect(
			await resolveFreshExternalAgentAihAuthority(env, identity),
		).toBeNull();
		recordId = identity.clientRecordId;
		sessionId = "different";
		expect(
			await resolveFreshExternalAgentAihAuthority(env, identity),
		).toBeNull();
		sessionId = identity.sessionId;
		sessionActive = false;
		expect(
			await resolveFreshExternalAgentAihAuthority(env, identity),
		).toBeNull();
		expect(
			await resolveFreshExternalAgentAihAuthority(env, {
				...identity,
				mcpServerId: "",
			}),
		).toBeNull();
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
		const env = {
			DESCOPE_PROJECT_ID: "Ptest",
			API_SERVICE: { fetch },
		} as unknown as CloudflareEnv;
		await expect(
			resolveAihM2mClientScopeContext(env, payload, "resource"),
		).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});
});
