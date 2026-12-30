import { inboundTraceIdFromHeaders } from "@tedix/mcp-shared/trace-context";
import { bindModernMcpRequest } from "@tedix/mcp-shared/protocol";
import {
	Client,
	StreamableHTTPClientTransport,
	UnauthorizedError,
	type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { NATIVE_CATALOG_TOOLS } from "./mcp/native-catalog-tools";
import { describe, expect, it, vi } from "vite-plus/test";
import worker, { InternalEntrypoint } from "./index";
import { handleMcpRequest } from "./mcp-request";
import { McpSubscriptionDurableObject } from "./subscription-durable-object";
import { resolveAihM2mClientScopeContext } from "./aih-m2m-scope-context";
import { validateAuth } from "./auth-helpers";
import { resolveHumanMcpSelection } from "./human-mcp-grant";
import { humanMcpGrantFailureResponse } from "./human-mcp-grant-cache";
import * as aggregateSurface from "./aggregate-surface";
// Load the registration graph during collection so the request timing covers
// serving the resource rather than compiling the server's lazy imports.
import "./mcp/app-tool-registration";
import "./mcp/home-surface-tools";

const { resolveGateway } = vi.hoisted(() => ({ resolveGateway: vi.fn() }));

vi.mock("./resolution", async (importOriginal) => ({
	...(await importOriginal<typeof import("./resolution")>()),
	resolveAppFromHostname: resolveGateway,
}));

vi.mock("./auth-helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("./auth-helpers")>()),
	validateAuth: vi.fn(async () => ({
		type: "oauth",
		userId: "human",
		organizationId: "hosting-org",
		scopes: [],
		payload: { sub: "human", dct: "org_tedix" },
	})),
}));

vi.mock("./human-mcp-grant", async (importOriginal) => ({
	...(await importOriginal<typeof import("./human-mcp-grant")>()),
	resolveHumanMcpSelection: vi.fn(async () => ({
		ok: true,
		selection: {
			organizations: [
				{
					organizationId: "org-id",
					descopeTenantId: "org_tedix",
					gatewaySlug: "tedix-unified",
				},
			],
		},
	})),
}));

vi.mock("./aih-m2m-scope-context", async (importOriginal) => ({
	...(await importOriginal<typeof import("./aih-m2m-scope-context")>()),
	resolveAihM2mClientScopeContext: vi.fn(async () => null),
}));

function createEnv(overrides: Record<string, unknown> = {}) {
	return {
		CORE_DATABASE_URL: "postgres://unused/tedix",
		...overrides,
	} as unknown as CloudflareEnv;
}

function productionEnv(overrides: Record<string, unknown> = {}) {
	return createEnv({
		ENVIRONMENT: "production",
		DESCOPE_PROJECT_ID: "Pfixture",
		MCP_URL: "https://mcp.tedix.dev",
		...overrides,
	});
}

function executionContext() {
	const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
	return {
		ctx: { waitUntil } as unknown as ExecutionContext,
		drain: () => Promise.all(waitUntil.mock.calls.map(([promise]) => promise)),
	};
}

function rpcRequest(
	url: string,
	method: string,
	params: Record<string, unknown>,
	headers: Record<string, string> = {},
) {
	return new Request(url, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
}

function modernRequest(
	url: string,
	method: string,
	params: Record<string, unknown>,
	headers: Record<string, string>,
	clientName = "index-test",
) {
	const bound = bindModernMcpRequest(method, params, { clientName });
	return rpcRequest(url, method, bound.params, {
		Accept: "application/json, text/event-stream",
		...bound.headers,
		...headers,
	});
}

function callTool(url: string, name: string, headers?: Record<string, string>) {
	return rpcRequest(url, "tools/call", { name, arguments: {} }, headers);
}

it("returns the unsupported MCP version error and logs no request secrets", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const { ctx, drain } = executionContext();
	try {
		const response = await worker.fetch(
			rpcRequest(
				"https://mcp.example.test/mcp?token=query-fixture",
				"tools/call",
				{ name: "work_get", arguments: { token: "argument-fixture" } },
				{
					Authorization: "Bearer header-fixture",
					"MCP-Protocol-Version": "unsupported",
				},
			),
			createEnv(),
			ctx,
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			jsonrpc: "2.0",
			id: 1,
			error: { code: -32_022, data: { requested: "unsupported" } },
		});
		await drain();
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "tedix.mcp.error",
				traceId: inboundTraceIdFromHeaders(response.headers),
				route: "/mcp",
				toolName: "work_get",
			}),
		);
		expect(JSON.stringify(warn.mock.calls)).not.toMatch(
			/query-fixture|argument-fixture|header-fixture/,
		);
	} finally {
		warn.mockRestore();
	}
});

it("logs the host and a content-free 503 reason while a rejected upload is still open", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const { ctx, drain } = executionContext();
	let upload!: ReadableStreamDefaultController<Uint8Array>;
	try {
		const init = {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			duplex: "half",
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					upload = controller;
				},
			}),
		};
		const response = await worker.fetch(
			new Request("https://mcp.example.test/mcp", init),
			createEnv({ CORE_STORE: "postgres", CORE_DATABASE_URL: undefined }),
			ctx,
		);
		expect(response.status).toBe(503);
		await drain();
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "tedix.mcp.error",
				httpStatus: 503,
				serverHost: "mcp.example.test",
				reason: "gateway_unexpected_error",
			}),
		);
		const exception = error.mock.calls
			.map(([fields]) => fields as Record<string, unknown>)
			.find((fields) => fields.event === "router.unhandled_exception");
		expect(exception).toMatchObject({
			errorClass: "Error",
			error: "Content omitted",
			throwSite: expect.arrayContaining([expect.stringMatching(/@/)]),
			slowestStep: expect.any(String),
		});
		expect(exception).not.toHaveProperty("errorStack");
	} finally {
		upload.close();
		warn.mockRestore();
		error.mockRestore();
	}
});

it("logs unmatched paths at debug and keeps path IDs out of diagnostics", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
	try {
		const id = "11111111-2222-3333-4444-555555555555";
		const env = createEnv({ MCP_URL: "https://mcp.example.test" });
		const { ctx, drain } = executionContext();
		const probe = await worker.fetch(
			new Request(`https://mcp.example.test/orgs/${id}/robots.txt`),
			env,
			ctx,
		);
		await drain();
		expect(probe.status).toBe(404);
		expect(probe.headers.has("X-Tedix-Unmatched-Route")).toBe(false);
		expect(warn).not.toHaveBeenCalledWith(
			expect.objectContaining({ event: "tedix.mcp.error", route: "other" }),
		);
		expect(debug).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "tedix.mcp.unmatched_route",
				route: "other",
			}),
		);
		expect(
			JSON.stringify([...debug.mock.calls, ...warn.mock.calls]),
		).not.toContain(id);
	} finally {
		warn.mockRestore();
		debug.mockRestore();
	}
});

it("delivers an internal tool-list change while the core store is unavailable", async () => {
	const env = createEnv();
	const subscription = new McpSubscriptionDurableObject(
		{ waitUntil: vi.fn() } as unknown as DurableObjectState,
		env,
	);
	const stream = await subscription.fetch(
		new Request("https://mcp-subscriptions.internal/listen", {
			method: "POST",
			body: JSON.stringify({
				requestId: 7,
				params: { notifications: { toolsListChanged: true } },
				mcpUrl: "https://mcp.example.test/mcp",
				authHeaders: {},
				corsOrigin: "https://client.example.test",
			}),
		}),
	);
	const reader = stream.body?.getReader();
	if (!reader) throw new Error("Missing subscription stream");
	try {
		await reader.read(); // Subscription acknowledgement
		Object.assign(env, {
			CORE_STORE: "postgres", // No connection configured after the stream opens.
			CORE_DATABASE_URL: undefined,
			MCP_SUBSCRIPTIONS: {
				getByName: () => ({
					fetch: (url: string, init: RequestInit) =>
						subscription.fetch(new Request(url, init)),
				}),
			},
		});
		const { ctx } = executionContext();
		const request = () =>
			new Request("https://mcp/__internal/subscriptions/publish", {
				method: "POST",
				headers: { "X-Service-Binding": "true" },
				body: JSON.stringify({
					appId: "app-fixture",
					method: "notifications/tools/list_changed",
				}),
			});
		expect((await worker.fetch(request(), env, ctx)).status).toBe(403);
		const response = await new InternalEntrypoint(ctx, env).fetch(request());
		expect(response.status).toBe(200);
		const { value } = await reader.read();
		expect(new TextDecoder().decode(value)).toContain(
			'"method":"notifications/tools/list_changed"',
		);
	} finally {
		await reader.cancel();
	}
});

describe("hybrid MCP first authorization", () => {
	const resource = "https://hybrid.mcp.tedix.dev/mcp";
	const issuer = "https://auth.example.test";
	const metadataUrl = new URL(
		"/.well-known/oauth-protected-resource",
		resource,
	);
	const permission = "mcp:work.read";

	function gateway(toolScopes: Record<string, string[]>) {
		const metadata = {
			mcpConfig: {
				authMode: "hybrid" as const,
				toolScopes,
				protectedResourceMetadata: {
					resource,
					authorization_servers: [issuer],
				},
			},
		};
		const app = {
			id: "hybrid-fixture",
			slug: "hybrid",
			name: "Hybrid fixture",
			domain: null,
			organizationId: null,
			metadata,
		};
		resolveGateway.mockResolvedValue({ app, metadata, tools: [] });
		const env = createEnv({
			ENVIRONMENT: "production",
			MCP_URL: "https://mcp.tedix.dev",
			API_SERVICE: {
				fetch: async () => Response.json({ json: { app, tools: [] } }),
			},
		});
		const { ctx } = executionContext();
		return (request: Request) => worker.fetch(request, env, ctx);
	}

	it("refuses protected calls before dispatch even with asserted negotiation", async () => {
		const fetchGateway = gateway({
			protected_read: [permission, "configured-endpoint", permission],
			internal_only: ["configured-endpoint"],
		});
		const dispatch = vi.spyOn(
			await import("./mcp-request"),
			"handleMcpRequest",
		);
		try {
			for (const [name, scope, headers] of [
				[
					"protected_read",
					permission,
					{
						"Mcp-Session-Id": "unissued-session",
						"Mcp-Challenge-Format": "tool-result",
						"User-Agent": "Codex",
						"X-Tedix-Auth-Client-Id":
							"https://chatgpt.com/oauth/codex/client.json",
					},
				],
				["internal_only", undefined, {}],
			] as const) {
				const response = await fetchGateway(callTool(resource, name, headers));
				expect(response.status).toBe(401);
				expect(response.headers.get("WWW-Authenticate")).toBe(
					`Bearer resource_metadata="${metadataUrl}"` +
						(scope ? `, scope="${scope}"` : ""),
				);
				expect(await response.json()).toMatchObject({
					error: "authentication_required",
					required_scopes: scope ? [scope] : [],
				});
			}
			expect(dispatch).not.toHaveBeenCalled();
		} finally {
			dispatch.mockRestore();
		}
	});

	it("lets the MCP SDK discover OAuth on 401, exchange a code and retry", async () => {
		const fetchGateway = gateway({ protected_read: [permission] });
		const dispatch = vi
			.spyOn(await import("./mcp-request"), "handleMcpRequest")
			.mockImplementation(async (request) => {
				const server = createMcpServer({
					name: "Hybrid fixture",
					version: "1",
				});
				server.registerTool("public_read", {}, async () => ({
					content: [{ type: "text", text: "public result" }],
				}));
				server.registerTool("protected_read", {}, async () => ({
					content: [{ type: "text", text: "protected result" }],
				}));
				return mountMcp(server, request, { route: "/mcp" });
			});
		let tokens: StoredOAuthTokens | undefined;
		let verifier = "";
		const redirectToAuthorization = vi.fn<(url: URL) => void>();
		const redirectUrl = "http://localhost:4242/callback";
		const transport = new StreamableHTTPClientTransport(new URL(resource), {
			authProvider: {
				redirectUrl,
				clientMetadata: {
					redirect_uris: [redirectUrl],
					token_endpoint_auth_method: "none",
				},
				clientInformation: () => ({ client_id: "fixture-client" }),
				tokens: () => tokens,
				saveTokens: (value) => {
					tokens = value;
				},
				redirectToAuthorization,
				saveCodeVerifier: (value) => {
					verifier = value;
				},
				codeVerifier: () => verifier,
			},
			fetch: async (input, init) => {
				const request = new Request(input, init);
				if (new URL(request.url).origin === metadataUrl.origin)
					return fetchGateway(request);
				if (request.url === `${issuer}/.well-known/oauth-authorization-server`)
					return Response.json({
						issuer,
						authorization_endpoint: `${issuer}/authorize`,
						token_endpoint: `${issuer}/token`,
						response_types_supported: ["code"],
						code_challenge_methods_supported: ["S256"],
					});
				expect(request.url).toBe(`${issuer}/token`);
				const form = new URLSearchParams(await request.text());
				expect(form.get("resource")).toBe(resource);
				return Response.json({
					access_token: "fixture-token",
					token_type: "Bearer",
					scope: permission,
				});
			},
		});
		const client = new Client(
			{ name: "hybrid-oauth-fixture", version: "1" },
			{ versionNegotiation: { mode: "legacy" } },
		);
		try {
			await client.connect(transport);
			expect(transport.sessionId).toBeUndefined();
			expect(await client.callTool({ name: "public_read" })).toMatchObject({
				content: [{ type: "text", text: "public result" }],
			});
			await expect(
				client.callTool({ name: "protected_read" }),
			).rejects.toBeInstanceOf(UnauthorizedError);
			expect(redirectToAuthorization).toHaveBeenCalledTimes(1);
			const [authorize] = redirectToAuthorization.mock.calls[0]!;
			expect(`${authorize.origin}${authorize.pathname}`).toBe(
				`${issuer}/authorize`,
			);
			expect(authorize.searchParams.get("scope")).toBe(permission);
			expect(authorize.searchParams.get("resource")).toBe(resource);
			await transport.finishAuth("fixture-code");

			vi.mocked(validateAuth).mockImplementationOnce(async (request) => {
				expect(request.headers.get("Authorization")).toBe(
					"Bearer fixture-token",
				);
				return {
					type: "oauth",
					userId: "fixture-user",
					scopes: [permission],
					payload: { sub: "fixture-user", iss: issuer, exp: 2000000000 },
					localDemo: true,
				};
			});
			expect(await client.callTool({ name: "protected_read" })).toMatchObject({
				content: [{ type: "text", text: "protected result" }],
			});
		} finally {
			await client.close();
			dispatch.mockRestore();
		}
	});
});

const authenticatedGateway = {
	app: {
		id: "fixture-app",
		slug: "fixture",
		name: "Fixture",
		organizationId: "fixture-org",
	},
	metadata: {
		mcpConfig: {
			authMode: "authenticated",
			descopeResourceId: "fixture-resource",
		},
	},
	tools: [],
};

it("refuses failed machine hydration before human grant checks or tool dispatch", async () => {
	resolveGateway.mockResolvedValue(authenticatedGateway);
	vi.mocked(validateAuth).mockResolvedValueOnce({
		type: "oauth",
		userId: "agent-record",
		scopes: [],
		payload: {
			sub: "agent-record",
			azp: "agent-client",
			iss: "fixture-issuer",
			exp: 2000000000,
		},
	});
	vi.mocked(resolveAihM2mClientScopeContext).mockRejectedValueOnce(
		new Error("registration unavailable"),
	);
	const grantChecks = vi.mocked(resolveHumanMcpSelection).mock.calls.length;
	const apiFetch = vi.fn();
	const checkerFetch = vi.fn();
	const response = await worker.fetch(
		callTool("https://fixture.mcp.tedix.dev/mcp", "heartbeat_work_attempt", {
			Authorization: "Bearer fixture",
		}),
		productionEnv({
			API_SERVICE: { fetch: apiFetch },
			GATEWAY_AUTH: { fetch: checkerFetch },
		}),
		executionContext().ctx,
	);
	expect(response.status).toBe(503);
	expect(response.headers.get("Retry-After")).toBeTruthy();
	expect(await response.json()).toMatchObject({
		error: "external_agent_validation_unavailable",
	});
	expect(vi.mocked(resolveHumanMcpSelection).mock.calls).toHaveLength(
		grantChecks,
	);
	expect(apiFetch).not.toHaveBeenCalled();
	// A cold gateway may wake the checker before machine validation fails.
	for (const call of checkerFetch.mock.calls)
		expect(call).toEqual(["https://gateway-auth/wake", { method: "POST" }]);
});

const grantAudience = "https://connect.mcp.tedix.dev/mcp";
const grantPayload = {
	sub: "fixture-user",
	iss: "https://auth.example.test",
	exp: 2000000000,
	aud: grantAudience,
	token_type: "access_token",
	azp: "fixture-client",
	dci: "fixture-consent",
	scope: "mcp:apps.read",
	tedixConsentRevision: "fixture-revision",
	tedixSelectedOrganizations: ["fixture-tenant"],
};
// Signing in again can skip the consent screen: no Tedix claims, so the check
// needs the token's fingerprint to see whether this sign-in was ended.
const {
	tedixConsentRevision: _revision,
	tedixSelectedOrganizations: _organizations,
	...repeatGrantPayload
} = grantPayload;
const accessTokenDigest = "a".repeat(64);
const grantConfig = {
	audience: grantAudience,
	mcpServerId: "fixture-resource",
	multiOrganization: true,
};
const realHumanGrant = () =>
	vi.importActual<typeof import("./human-mcp-grant")>("./human-mcp-grant");

it.each([
	["grant_store_busy", "2", "signed", grantPayload],
	["grant_store_busy", "2", "repeat", repeatGrantPayload],
	["provider_timeout", "5", "signed", grantPayload],
	["provider_timeout", "5", "repeat", repeatGrantPayload],
] as const)(
	"backs off %s (Retry-After %s) for a %s sign-in without issuing an OAuth challenge",
	async (reason, retryAfter, _signIn, payload) => {
		const grant = await realHumanGrant();
		const fetch = async () =>
			Response.json({
				json: { allowed: false, reason, organizations: [] },
			});
		const result = await grant.resolveHumanMcpSelection(
			{ ...payload },
			createEnv({ GATEWAY_AUTH: { fetch } }),
			{ ...grantConfig, accessTokenDigest },
		);
		if (result.ok) throw new Error("Unavailable grant check allowed access");
		const response = humanMcpGrantFailureResponse(
			result,
			new URL(grantAudience).hostname,
		);
		expect(response.status).toBe(503);
		expect(response.headers.get("Retry-After")).toBe(retryAfter);
		expect(response.headers.get("X-Tedix-Grant-Reason")).toBe(reason);
		expect(response.headers.has("WWW-Authenticate")).toBe(false);
	},
);

it("refuses a stalled human grant within the tool deadline without a second API call", async () => {
	const grant = await realHumanGrant();
	resolveGateway.mockResolvedValue(authenticatedGateway);
	const started = Promise.withResolvers<void>();
	const check = vi.fn(() => {
		started.resolve();
		return new Promise<Response>(() => {});
	});
	const fetch = async (input: RequestInfo | URL) =>
		new Request(input).url.endsWith("/wake")
			? new Response(null, { status: 204 })
			: check();
	vi.mocked(resolveHumanMcpSelection).mockImplementationOnce(
		(_payload, env, options) =>
			grant.resolveHumanMcpSelection(grantPayload, env, {
				...options,
				...grantConfig,
			}),
	);
	vi.useFakeTimers();
	try {
		const response = worker.fetch(
			callTool(grantAudience, "code", { Authorization: "Bearer fixture" }),
			productionEnv({ GATEWAY_AUTH: { fetch } }),
			executionContext().ctx,
		);
		await started.promise;
		await vi.advanceTimersByTimeAsync(4000);
		expect(check).toHaveBeenCalledTimes(1);
		const refusal = await response;
		expect(refusal.status).toBe(503);
		expect(await refusal.json()).toMatchObject({
			reason: "grant_check_timeout",
		});
	} finally {
		vi.useRealTimers();
	}
});

it("keeps a cold grant check alive and refreshes the verified selection off the read path", async () => {
	const grant = await realHumanGrant();
	const payload = { ...grantPayload, sub: "fixture-cache-user" };
	const organizations = [
		{
			organizationId: "fixture-org",
			descopeTenantId: "fixture-tenant",
			gatewaySlug: "fixture",
		},
	];
	const cold = Promise.withResolvers<Response>();
	const refresh = Promise.withResolvers<Response>();
	const refreshStarted = Promise.withResolvers<void>();
	const fetch = vi
		.fn()
		.mockReturnValueOnce(cold.promise)
		.mockImplementationOnce(() => {
			refreshStarted.resolve();
			return refresh.promise;
		})
		.mockImplementation(async () =>
			Response.json({
				json: { allowed: false, reason: "provider_timeout", organizations: [] },
			}),
		);
	const deferred: Promise<unknown>[] = [];
	const env = createEnv({ GATEWAY_AUTH: { fetch } });
	const resolve = (readOnly: boolean) =>
		grant.resolveHumanMcpSelection(payload, env, {
			...grantConfig,
			isReadOnlyCall: async () => readOnly,
			waitUntil: (promise) => deferred.push(promise),
			maxBudgetMs: 3_300,
		});
	const allowed = {
		allowed: true,
		consentRevision: "fixture-revision",
		organizations,
		effectiveScopes: ["mcp:apps.read"],
	};

	vi.useFakeTimers();
	try {
		const first = resolve(true);
		await vi.advanceTimersByTimeAsync(3_300);
		await expect(first).resolves.toMatchObject({
			ok: false,
			reason: "grant_check_timeout",
		});
		expect(deferred).toHaveLength(1);
		cold.resolve(Response.json({ json: allowed }));
		await Promise.all(deferred.splice(0));
		await vi.advanceTimersByTimeAsync(5_000);

		const cached = {
			ok: true,
			selection: { organizations, allowedTools: null },
		};
		await expect(
			Promise.all([resolve(true), resolve(true)]),
		).resolves.toMatchObject([cached, cached]);
		expect(deferred).toHaveLength(1);
		// The service binding hashes the request asynchronously before fetching.
		await refreshStarted.promise;

		const write = resolve(false);
		await vi.advanceTimersByTimeAsync(3_300);
		await expect(write).resolves.toMatchObject({
			ok: false,
			reason: "grant_check_timeout",
		});
		expect(fetch).toHaveBeenCalledTimes(2);

		refresh.resolve(
			Response.json({ json: { ...allowed, allowedTools: ["fixture-read"] } }),
		);
		await Promise.all(deferred.splice(0));
		await expect(resolve(true)).resolves.toMatchObject({
			ok: true,
			selection: { allowedTools: ["fixture-read"] },
		});
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await expect(resolve(true)).resolves.toMatchObject({
			ok: false,
			reason: "provider_timeout",
		});
	} finally {
		vi.useRealTimers();
	}
});

describe("human MCP consent scope ceiling", () => {
	it("denies an admin tool when the refreshed token exceeds the stored consent", async () => {
		resolveGateway.mockResolvedValue({
			...authenticatedGateway,
			metadata: {
				mcpConfig: {
					...authenticatedGateway.metadata.mcpConfig,
					toolScopes: { admin_only: ["platform:admin"] },
				},
			},
			tools: [
				{
					id: "fixture-tool",
					toolId: "admin_only",
					enabled: true,
					config: { transport: "rpc", endpoint: "fixture/admin" },
				},
			],
		});
		vi.mocked(validateAuth).mockResolvedValueOnce({
			type: "oauth",
			userId: "fixture-user",
			organizationId: "fixture-tenant",
			scopes: ["mcp:work.read", "platform:admin"],
			payload: {
				sub: "fixture-user",
				dct: "fixture-tenant",
				exp: 2000000000,
				iss: "fixture-issuer",
			},
		});
		vi.mocked(resolveHumanMcpSelection).mockResolvedValueOnce({
			ok: true,
			selection: {
				effectiveScopes: ["mcp:work.read"],
				organizations: [
					{
						organizationId: "fixture-org",
						descopeTenantId: "fixture-tenant",
						gatewaySlug: "fixture",
					},
				],
			},
		});
		const response = await worker.fetch(
			callTool("https://fixture.mcp.tedix.dev/mcp", "admin_only", {
				Authorization: "Bearer fixture",
				"Mcp-Method": "tools/call",
				"Mcp-Name": "admin_only",
			}),
			productionEnv({
				API_SERVICE: {
					fetch: async () =>
						Response.json({ json: { descopeTenantId: "fixture-tenant" } }),
				},
			}),
			executionContext().ctx,
		);
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			error: "insufficient_scope",
			missing_scopes: ["platform:admin"],
		});
	});
});

it("gives a direct organization sign-in its native Work catalog and refuses another organization's grant", async () => {
	resolveGateway.mockResolvedValue({
		...authenticatedGateway,
		metadata: {
			mcpConfig: { ...authenticatedGateway.metadata.mcpConfig, codeMode: true },
		},
	});
	const getInfo = async (organizationId: string) => {
		vi.mocked(validateAuth).mockResolvedValueOnce({
			type: "oauth",
			userId: "fixture-user",
			organizationId: "fixture-tenant",
			scopes: ["mcp:catalog.read"],
			payload: {
				sub: "fixture-user",
				dct: "fixture-tenant",
				exp: 2000000000,
				iss: "fixture-issuer",
			},
		});
		vi.mocked(resolveHumanMcpSelection).mockResolvedValueOnce({
			ok: true,
			selection: {
				organizations: [
					{
						organizationId,
						descopeTenantId: "fixture-tenant",
						gatewaySlug: "fixture",
					},
				],
			},
		});
		return worker.fetch(
			modernRequest(
				"https://fixture.mcp.tedix.dev/mcp",
				"tools/call",
				{ name: "get_info", arguments: {} },
				{ Authorization: "Bearer fixture" },
			),
			productionEnv({
				API_SERVICE: {
					fetch: async () =>
						Response.json({
							json: { skills: [], descopeTenantId: "fixture-tenant" },
						}),
				},
			}),
			executionContext().ctx,
		);
	};
	const own = await getInfo("fixture-org");
	expect(own.status, await own.clone().text()).toBe(200);
	expect(await own.json()).toMatchObject({
		result: {
			structuredContent: {
				nativeContext: { organizationId: "fixture-org" },
				nativeCatalog: { status: "usable" },
			},
		},
	});
	const other = await getInfo("other-org");
	expect(other.status).toBe(403);
	expect(await other.json()).toMatchObject({
		error: "human_mcp_tenant_mismatch",
	});
});

it("checks the Tedix OS page's mounted tools against its own organization's rules", async () => {
	const callMountedTool = async (
		appOrganizationId: string,
		policy: { fenced: boolean } | null,
	) => {
		resolveGateway.mockResolvedValue({
			...authenticatedGateway,
			app: { ...authenticatedGateway.app, organizationId: appOrganizationId },
			tools: [
				{
					id: "mounted-row",
					toolId: "cms_fixture__list_versions",
					name: "List versions",
					toolTypeId: "fixture-type",
					enabled: true,
					inputSchema: { type: "object", properties: {} },
					annotations: { readOnlyHint: true },
					config: {
						transport: "mcp",
						mcpServerUrl: "https://upstream.example.test/mcp",
						mcpToolName: "list_versions",
					},
				},
			],
		});
		// The page forwards its own session: only the sign-in provider's tenant.
		vi.mocked(validateAuth).mockResolvedValueOnce({
			type: "oauth",
			userId: "fixture-user",
			organizationId: "fixture-tenant",
			scopes: ["mcp:content.read"],
			payload: {
				sub: "fixture-user",
				dct: "fixture-tenant",
				exp: 2000000000,
				iss: "fixture-issuer",
			},
		});
		const asked: unknown[] = [];
		const upstream = vi
			.spyOn(globalThis, "fetch")
			.mockRejectedValue(new Error("upstream reached"));
		const { ctx } = executionContext();
		try {
			const response = await new InternalEntrypoint(
				ctx,
				productionEnv({
					API_SERVICE: {
						fetch: async (input: RequestInfo, init?: RequestInit) => {
							const request = new Request(input, init);
							if (
								!request.url.endsWith(
									"/resolveTenantPolicyOrganizationPresence",
								)
							)
								return Response.json({
									json: {
										skills: [],
										descopeTenantId: `${appOrganizationId.split("-")[0]}-tenant`,
									},
								});
							const { json } = await request.json<{
								json: { organizationId: string };
							}>();
							asked.push(json.organizationId);
							// The API compares this with the canonical organization UUID.
							return json.organizationId === appOrganizationId && policy
								? Response.json({ json: policy })
								: Response.json(
										{ json: { code: "FORBIDDEN", message: "Forbidden" } },
										{ status: 403 },
									);
						},
					},
				}),
			).fetch(
				modernRequest(
					"https://fixture.mcp.tedix.dev/mcp",
					"tools/call",
					{ name: "cms_fixture__list_versions", arguments: {} },
					{
						Authorization: "Bearer fixture",
						"X-Service-Binding": "true",
						"X-Tedix-Browser-Bridge": "true",
					},
				),
			);
			return {
				asked,
				status: response.status,
				text: await response.text(),
				reached: upstream.mock.calls.length > 0,
			};
		} finally {
			upstream.mockRestore();
		}
	};
	const unverified = "tool policy could not be verified";

	const own = await callMountedTool("fixture-org", { fenced: false });
	expect(own.asked).toEqual(["fixture-org"]);
	expect(own.text).not.toContain(unverified);
	expect(own.reached).toBe(true);

	// A recorded rule or an unanswered question still stops the call.
	for (const policy of [{ fenced: true }, null]) {
		const refused = await callMountedTool("fixture-org", policy);
		expect(refused.text).toContain(unverified);
		expect(refused.reached).toBe(false);
	}

	// Another organization's gateway never becomes the caller's own.
	const other = await callMountedTool("other-org", { fenced: false });
	expect(other).toMatchObject({ status: 403, asked: [], reached: false });
});

it("keeps the Work request audit out of a tedi's MCP tool list", async () => {
	const tools = (
		[
			["list_work_interaction_audit", "listAudit"],
			["list_work_interactions", "listInbox"],
		] as const
	).map(([toolId, procedure]) => ({
		...NATIVE_CATALOG_TOOLS[0]!,
		id: toolId,
		toolId,
		title: toolId,
		description: toolId,
		enabled: true,
		authRequired: true,
		toolTypeId: "rpc",
		inputSchema: { type: "object" as const, properties: {} },
		config: { transport: "rpc", endpoint: `workInteractions/${procedure}` },
	}));
	const app: Parameters<typeof handleMcpRequest>[1] = {
		app: {
			id: "request-tools",
			slug: "requests",
			name: "Requests",
			domain: null,
		},
		metadata: {
			mcpConfig: {
				authMode: "authenticated",
				capabilities: [],
				enforcePolicies: false,
			},
		},
		tools,
	};
	for (const tedi of [true, false]) {
		const response = await handleMcpRequest(
			modernRequest(
				"https://requests.example.test/mcp",
				"tools/list",
				{},
				{
					"x-tedix-auth-type": tedi ? "service" : "oauth",
					"x-tedix-auth-user-id": tedi ? "tedi-id" : "owner-id",
					"x-tedix-auth-scopes": "mcp:messaging.read",
					...(tedi ? { "x-tedix-auth-tedi-id": "tedi-id" } : {}),
				},
			),
			app,
			createEnv({
				API_SERVICE: {
					fetch: async () => Response.json({ json: { skills: [] } }),
				},
			}),
			executionContext().ctx,
		);
		expect(response.status, await response.clone().text()).toBe(200);
		const { result } = await response.json<{
			result: { tools: { name: string }[] };
		}>();
		const names = result.tools.map((tool) => tool.name);
		expect(names).toContain("list_work_interactions");
		expect(names.includes("list_work_interaction_audit")).toBe(!tedi);
	}
});

it("serves the OS chat widget shell on a cold aggregate host", async () => {
	const aggregate = vi
		.spyOn(aggregateSurface, "aggregateAndPrefixTools")
		.mockRejectedValue(new Error("Aggregate catalog is unavailable"));
	const fetchWidget = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(
			async () => new Response("<html><body>Widget shell</body></html>"),
		);
	const app: Parameters<typeof handleMcpRequest>[1] = {
		app: {
			id: "widget-gateway",
			slug: "widget-gateway",
			name: "Widget Gateway",
			domain: null,
		},
		metadata: {
			mcpConfig: {
				authMode: "authenticated",
				capabilities: [],
				enforcePolicies: false,
				aggregateApps: [{ slug: "provider-app", appId: "provider-app-id" }],
			},
		},
		tools: [],
	};
	const uri = "ui://widgets/mcp-app/widget-gateway/r/invoice-follow-up.html";
	try {
		const response = await handleMcpRequest(
			modernRequest(
				"https://widget-gateway.example.test/mcp",
				"resources/read",
				{ uri },
				{
					"X-Service-Binding": "true",
					"X-Tedix-Browser-Bridge": "true",
					"x-tedix-auth-type": "oauth",
					"x-tedix-auth-user-id": "widget-reader",
				},
				"tedix-os-widget-proxy",
			),
			app,
			createEnv({
				MCP_UI_URL: "https://widgets.example.test",
				API_SERVICE: {
					fetch: async () => Response.json({ json: { skills: [] } }),
				},
			}),
			executionContext().ctx,
		);
		expect(response.status, await response.clone().text()).toBe(200);
		expect(await response.json()).toMatchObject({
			result: {
				contents: [{ uri, text: expect.stringContaining("Widget shell") }],
			},
		});
		expect(aggregate).not.toHaveBeenCalled();
	} finally {
		fetchWidget.mockRestore();
		aggregate.mockRestore();
	}
});

describe("Connect compact protocol organization routing", () => {
	const organization = {
		organizationId: "org-id",
		descopeTenantId: "org_tedix",
		gatewaySlug: "tedix-unified",
	};
	const connect = {
		app: { id: "connect", slug: "connect", name: "Tedix Connect" },
		metadata: { mcpConfig: { codeMode: true, multiOrgConsent: true } },
		tools: [],
	} as never;
	const selection = { organizations: [organization] };
	function send(
		method: string,
		params: Record<string, unknown>,
		headers: Record<string, string> = {},
		grant: typeof selection | null = selection,
	) {
		return handleMcpRequest(
			modernRequest(grantAudience, method, params, {
				"x-tedix-auth-type": "oauth",
				"x-tedix-auth-user-id": "human",
				"x-tedix-auth-org-id": "hosting-org",
				...headers,
			}),
			connect,
			createEnv(),
			executionContext().ctx,
			grant,
		);
	}

	it.each([
		{ error: "organization_target_invalid", status: 403, headers: undefined },
		{
			error: "organization_target_ambiguous",
			status: 400,
			headers: { "X-Tedix-Organization": "tedix" },
		},
	])(
		"rejects a Code Mode call with $error",
		async ({ error, status, headers }) => {
			const response = await send(
				"tools/call",
				{
					name: "code",
					arguments: { code: "async () => null", organization: "unselected" },
				},
				headers,
			);
			expect(response.status).toBe(status);
			expect(await response.json()).toMatchObject({ error });
		},
	);
	it("requires a verified human grant before compact discovery", async () => {
		const response = await send(
			"server/discover",
			{},
			{ "X-Tedix-Organization": "tedix" },
			null,
		);
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			error: "multi_org_grant_required",
		});
	});
	it("rejects a gateway resolved for the wrong organization", async () => {
		const headers = {
			"x-tedix-auth-type": "external_agent",
			"x-tedix-auth-org-id": organization.organizationId,
		};
		expect((await send("tools/list", {}, headers, null)).status).toBe(403);

		resolveGateway.mockResolvedValueOnce({
			app: {
				id: "other",
				slug: organization.gatewaySlug,
				organizationId: "other-org",
			},
			metadata: { mcpConfig: { codeMode: true } },
			tools: [],
		});
		const response = await send("tools/list", {}, headers);
		expect(resolveGateway).toHaveBeenLastCalledWith(
			{ type: "subdomain", appSlug: organization.gatewaySlug },
			expect.anything(),
			expect.anything(),
		);
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			error: "organization_gateway_unavailable",
		});
	});
});

it("records exactly one 403 audit denial for a delegated tenant mismatch", async () => {
	resolveGateway.mockResolvedValueOnce({
		app: {
			id: "delegated-app",
			slug: "delegated",
			organizationId: "app-org",
		},
		metadata: { mcpConfig: { authMode: "authenticated" } },
		tools: [],
	});
	const url = "https://delegated.mcp.tedix.dev/mcp";
	vi.mocked(validateAuth).mockResolvedValueOnce({
		type: "delegated-mcp",
		claims: {
			runId: "run-fixture",
			homeRunId: "home-run-fixture",
			workItemId: "work-fixture",
			tediId: "tedi-fixture",
			organizationId: "claimed-org",
			scopes: [],
			audience: url,
		},
	});
	const auditEvents: unknown[] = [];
	const { ctx, drain } = executionContext();
	const response = await worker.fetch(
		callTool(url, "work_get", { Authorization: "Bearer fixture" }),
		productionEnv({
			API_SERVICE: {
				fetch: async (request: Request) => {
					const path = new URL(request.url).pathname;
					if (path.endsWith("/tedis/get"))
						return Response.json({ json: { organizationId: "profile-org" } });
					if (path.endsWith("/audit/createEvent")) {
						const body = (await request.json()) as { json: unknown };
						auditEvents.push(body.json);
						return Response.json({ json: {} });
					}
					throw new Error(`Unexpected API request: ${path}`);
				},
			},
		}),
		ctx,
	);
	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({
		error: "delegated_tenant_mismatch",
	});
	await drain();
	expect(auditEvents).toEqual([
		expect.objectContaining({
			organizationId: "app-org",
			action: "mcp.access.denied",
			resourceId: "work_get",
			metadata: expect.objectContaining({
				denialReason: "delegated_tenant_mismatch",
				httpStatus: 403,
			}),
		}),
	]);
});

describe("credential-free local MCP resource boundary", () => {
	it("still requires a provider resource for ordinary OAuth despite a forged local header", async () => {
		resolveGateway.mockResolvedValue({
			app: {
				id: "cloud-app",
				slug: "cloud",
				name: "Cloud",
				organizationId: "cloud-org",
			},
			metadata: { mcpConfig: { codeMode: true, authMode: "authenticated" } },
			tools: [],
		});
		const request = modernRequest(
			"https://cloud.mcp.tedix.dev/mcp",
			"server/discover",
			{},
			{
				Authorization: "Bearer fixture",
				"X-Tedix-Auth-Local-Demo": "true",
			},
		);
		const response = await worker.fetch(
			request,
			productionEnv(),
			executionContext().ctx,
		);
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			error: "human_mcp_resource_not_configured",
		});
	});
});

describe("public ingress configured native catalog", () => {
	it("lists and calls through verified auth, and strips forged capability headers", async () => {
		const toolName = "search_native_tools";
		const app = {
			app: {
				id: "fictional-public-app",
				slug: "fictional",
				name: "Fictional",
				organizationId: "org-id",
				visibility: "public",
			},
			metadata: {
				mcpConfig: {
					codeMode: true,
					authMode: "authenticated",
					enforcePolicies: false,
					toolScopes: {},
				},
			},
			tools: [],
		};
		resolveGateway.mockResolvedValue(app);
		const loads = vi.fn(() => {
			throw new Error("Loader forbidden");
		});
		const api = vi.fn(async (_request: RequestInfo | URL) =>
			Response.json({
				json: { skills: [], descopeTenantId: "personal_local-demo-owner" },
			}),
		);
		const env = createEnv({
			ENVIRONMENT: "development",
			MCP_URL: "http://localhost:3000",
			DESCOPE_PROJECT_ID: "local-development-disabled",
			API_SERVICE: { fetch: api },
			LOADER: { load: loads, get: loads },
		});
		async function invoke(
			method: "tools/list" | "tools/call",
			granted: string[],
		) {
			vi.mocked(validateAuth).mockResolvedValueOnce({
				type: "oauth",
				userId: "local-demo-owner",
				organizationId: "org-id",
				scopes: granted,
				localDemo: true,
				payload: {
					sub: "local-demo-owner",
					dct: "personal_local-demo-owner",
					exp: 2000000000,
					iss: "fictional-issuer",
				},
			});
			const request = modernRequest(
				"http://localhost:3000/mcp?appSlug=fictional",
				method,
				method === "tools/call"
					? { name: toolName, arguments: { query: "" } }
					: {},
				{
					Authorization: "Bearer offline-fixture",
					"x-tedix-auth-type": "service",
					"x-tedix-auth-scopes": "mcp:catalog.read platform:admin",
				},
			);
			return worker.fetch(request, env, executionContext().ctx);
		}
		const listed = await invoke("tools/list", ["mcp:catalog.read"]);
		expect(listed.status, await listed.clone().text()).toBe(200);
		expect(await listed.json()).toMatchObject({
			result: {
				tools: expect.arrayContaining([
					expect.objectContaining({ name: toolName }),
				]),
			},
		});
		expect(
			api.mock.calls.some(([request]) =>
				/getBySlugWithTools|rankDiscovery|skills/.test(
					new URL((request as Request).url).pathname,
				),
			),
		).toBe(false);

		const called = await invoke("tools/call", ["mcp:catalog.read"]);
		expect(called.status, await called.clone().text()).toBe(200);
		expect(await called.json()).toMatchObject({
			result: { structuredContent: { results: expect.any(Array) } },
		});
		expect((await invoke("tools/call", ["mcp:work.read"])).status).toBe(403);
		expect(loads).not.toHaveBeenCalled();
	});
});

it("keeps the exchange endpoint's exact-one-credential rejection at ingress", async () => {
	const apiFetch = vi.fn();
	const response = await worker.fetch(
		new Request("https://example.mcp.tedix.dev/external-agents/session", {
			method: "POST",
			headers: {
				Authorization: "Bearer fixture-workload",
				"X-API-Key": "sk_fictional_bootstrap",
			},
			body: "{}",
		}),
		createEnv({ API_SERVICE: { fetch: apiFetch } }),
		executionContext().ctx,
	);
	expect(response.status).toBe(401);
	expect(apiFetch).not.toHaveBeenCalled();
});
