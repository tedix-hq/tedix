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
import * as aggregateSurface from "./aggregate-surface";
// Load the registration graph during collection so the request timing covers
// serving the resource rather than compiling the server's lazy imports.
import "./mcp/app-tool-registration";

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
		...overrides,
	} as unknown as CloudflareEnv;
}

it("logs the route and tool for a rejected MCP call without exposing its inputs", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
	const ctx = { waitUntil } as unknown as ExecutionContext;
	try {
		const response = await worker.fetch(
			new Request("https://mcp.example.test/mcp?token=query-fixture", {
				method: "POST",
				headers: {
					Authorization: "Bearer header-fixture",
					"Content-Type": "application/json",
					"MCP-Protocol-Version": "unsupported",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "work_get",
						arguments: { token: "argument-fixture" },
					},
				}),
			}),
			createEnv(),
			ctx,
		);
		expect(response.status).toBe(400);
		await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
		expect(warn).toHaveBeenCalledWith({
			component: "mcp.router",
			message: "[MCP] request failed",
			event: "tedix.mcp.error",
			traceId: inboundTraceIdFromHeaders(response.headers),
			httpStatus: 400,
			method: "POST",
			route: "/mcp",
			mcpMethod: "tools/call",
			toolName: "work_get",
		});
	} finally {
		warn.mockRestore();
	}
});

it("names why a 503 was returned and the host that returned it", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
	try {
		const response = await worker.fetch(
			new Request("https://mcp.example.test/mcp", { method: "POST" }),
			createEnv({ CORE_STORE: "postgres" }),
			{ waitUntil } as unknown as ExecutionContext,
		);
		expect(response.status).toBe(503);
		await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "tedix.mcp.error",
				httpStatus: 503,
				serverHost: "mcp.example.test",
				reason: "gateway_unexpected_error",
			}),
		);
	} finally {
		vi.restoreAllMocks();
	}
});

it("logs a 503 with its reason while a rejected upload is still open", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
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
			createEnv({ CORE_STORE: "postgres" }),
			{ waitUntil } as unknown as ExecutionContext,
		);
		expect(response.status).toBe(503);
		await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				httpStatus: 503,
				reason: "gateway_unexpected_error",
			}),
		);
	} finally {
		upload.close();
		vi.restoreAllMocks();
	}
});

it("logs a bounded route label, never an ID from the path", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
	try {
		const id = "11111111-2222-3333-4444-555555555555";
		const env = createEnv({ MCP_URL: "https://mcp.example.test" });
		const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
		await worker.fetch(
			new Request(`https://mcp.example.test/orgs/${id}/probe`),
			env,
			ctx,
		);
		await worker.fetch(
			new Request(`https://mcp.example.test/.well-known/${id}`),
			env,
			ctx,
		);
		const response = await worker.fetch(
			new Request(`https://mcp.example.test/mcp/workspaces/${id}`, {
				method: "PUT",
			}),
			env,
			ctx,
		);
		expect(response.status).toBeGreaterThanOrEqual(400);
		const logged = [...debug.mock.calls, ...warn.mock.calls];
		expect(logged.length).toBeGreaterThan(0);
		expect(JSON.stringify(logged)).not.toContain(id);
		expect(
			logged.map(([fields]) => (fields as { route?: string }).route),
		).toContain("other");
		expect(
			logged.every(([fields]) =>
				["/mcp", "/.well-known/*", "other"].includes(
					(fields as { route?: string }).route ?? "",
				),
			),
		).toBe(true);
	} finally {
		warn.mockRestore();
		debug.mockRestore();
	}
});

it("logs a scanner probe to an unmatched path at debug, not as an MCP error", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
	try {
		const response = await worker.fetch(
			new Request("https://mcp.example.test/robots.txt"),
			createEnv({ MCP_URL: "https://mcp.example.test" }),
			{ waitUntil: vi.fn() } as unknown as ExecutionContext,
		);
		expect(response.status).toBe(404);
		expect(response.headers.has("X-Tedix-Unmatched-Route")).toBe(false);
		expect(warn).not.toHaveBeenCalledWith(
			expect.objectContaining({ message: "[MCP] request failed" }),
		);
		expect(debug).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "tedix.mcp.unmatched_route",
				message: "[MCP] unmatched route",
				route: "other",
			}),
		);
	} finally {
		warn.mockRestore();
		debug.mockRestore();
	}
});

it("logs the class of an unhandled exception without its message", async () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		// No Postgres connection is configured, so opening the core store throws.
		const response = await worker.fetch(
			new Request("https://mcp.example.test/mcp", { method: "POST" }),
			createEnv({ CORE_STORE: "postgres" }),
			{ waitUntil: vi.fn() } as unknown as ExecutionContext,
		);
		expect(response.status).toBe(503);
		const entry = error.mock.calls
			.map(([fields]) => fields as Record<string, unknown>)
			.find((fields) => fields?.event === "router.unhandled_exception");
		expect(entry).toMatchObject({
			component: "mcp.router",
			errorClass: "Error",
			messageClass: "unclassified",
			error: "Content omitted",
		});
		expect(entry).not.toHaveProperty("errorStack");
	} finally {
		error.mockRestore();
	}
});

it("delivers an internal tool-list change while the core store is unavailable", async () => {
	const env = createEnv();
	const subscription = new McpSubscriptionDurableObject(
		{} as DurableObjectState,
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
			MCP_SUBSCRIPTIONS: {
				getByName: () => ({
					fetch: (url: string, init: RequestInit) =>
						subscription.fetch(new Request(url, init)),
				}),
			},
		});
		const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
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
		expect(await response.json()).toMatchObject({ ok: true, delivered: 1 });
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
		const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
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
			for (const [name, headers, scopes] of [
				["protected_read", {}, [permission]],
				[
					"protected_read",
					{
						"Mcp-Session-Id": "unissued-session",
						"Mcp-Challenge-Format": "tool-result",
						"User-Agent": "Codex",
						"X-Tedix-Auth-Client-Id":
							"https://chatgpt.com/oauth/codex/client.json",
					},
					[permission],
				],
				["internal_only", {}, []],
			] as const) {
				const response = await fetchGateway(
					new Request(resource, {
						method: "POST",
						headers: { "Content-Type": "application/json", ...headers },
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: 7,
							method: "tools/call",
							params: { name, arguments: {} },
						}),
					}),
				);
				expect(response.status).toBe(401);
				expect(response.headers.get("WWW-Authenticate")).toBe(
					`Bearer resource_metadata="${metadataUrl}"` +
						(scopes.length ? `, scope="${scopes.join(" ")}"` : ""),
				);
				expect(await response.json()).toEqual({
					error: "authentication_required",
					message: "This tool requires authentication.",
					required_scopes: scopes,
					missing_scopes: [],
					hint: "Sign in to this MCP server from your client and retry.",
				});
			}
			expect(dispatch).not.toHaveBeenCalled();
		} finally {
			dispatch.mockRestore();
		}
	});

	it("lets the MCP SDK discover OAuth on 401, exchange a code and retry", async () => {
		const fetchGateway = gateway({ protected_read: [permission] });
		const protectedRead = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "protected result" }],
		}));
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
				server.registerTool("protected_read", {}, protectedRead);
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
				expect(form.get("grant_type")).toBe("authorization_code");
				expect(form.get("code")).toBe("fixture-code");
				expect(form.get("code_verifier")).toBe(verifier);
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
			const dispatchCount = dispatch.mock.calls.length;
			await expect(
				client.callTool({ name: "protected_read" }),
			).rejects.toBeInstanceOf(UnauthorizedError);
			expect(dispatch).toHaveBeenCalledTimes(dispatchCount);
			expect(protectedRead).not.toHaveBeenCalled();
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
			expect(protectedRead).toHaveBeenCalledTimes(1);
		} finally {
			await client.close();
			dispatch.mockRestore();
		}
	});
});

it("refuses failed machine hydration before human grant checks or tool dispatch", async () => {
	resolveGateway.mockResolvedValue({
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
	});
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
	const response = await worker.fetch(
		new Request("https://fixture.mcp.tedix.dev/mcp", {
			method: "POST",
			headers: {
				Authorization: "Bearer fixture",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "heartbeat_work_attempt", arguments: {} },
			}),
		}),
		createEnv({
			ENVIRONMENT: "production",
			DESCOPE_PROJECT_ID: "Pfixture",
			MCP_URL: "https://mcp.tedix.dev",
			API_SERVICE: { fetch: apiFetch },
		}),
		{ waitUntil: vi.fn() } as unknown as ExecutionContext,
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
});

it.each([
	["grant_store_busy", "2"],
	["provider_timeout", "5"],
] as const)(
	"backs off %s without issuing an OAuth challenge",
	async (reason, retryAfter) => {
		const grant =
			await vi.importActual<typeof import("./human-mcp-grant")>(
				"./human-mcp-grant",
			);
		const audience = "https://connect.mcp.tedix.dev/mcp";
		const fetch = vi.fn(async () =>
			Response.json({
				json: { allowed: false, reason, organizations: [] },
			}),
		);
		const result = await grant.resolveHumanMcpSelection(
			{
				sub: "fixture-user",
				iss: "https://auth.example.test",
				exp: 2000000000,
				aud: audience,
				token_type: "access_token",
				azp: "fixture-client",
				dci: "fixture-consent",
				scope: "mcp:apps.read",
			},
			createEnv({ API_SERVICE: { fetch } }),
			{ audience, mcpServerId: "fixture-resource", multiOrganization: true },
		);
		if (result.ok) throw new Error("Unavailable grant check allowed access");
		const response = grant.humanMcpGrantFailureResponse(
			result,
			new URL(audience).hostname,
		);
		expect(response.status).toBe(503);
		expect(response.headers.get("Retry-After")).toBe(retryAfter);
		expect(response.headers.get("X-Tedix-Grant-Reason")).toBe(reason);
		expect(response.headers.has("WWW-Authenticate")).toBe(false);
		expect(await response.json()).toMatchObject({ reason });
		expect(fetch).toHaveBeenCalledTimes(1);
	},
);

it("keeps a cold grant check alive and refreshes the verified selection off the read path", async () => {
	const grant =
		await vi.importActual<typeof import("./human-mcp-grant")>(
			"./human-mcp-grant",
		);
	const audience = "https://connect.mcp.tedix.dev/mcp";
	const payload = {
		sub: "fixture-cache-user",
		iss: "https://auth.example.test",
		exp: 2000000000,
		aud: audience,
		token_type: "access_token",
		azp: "fixture-client",
		dci: "fixture-consent",
		scope: "mcp:apps.read",
	};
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
	const env = createEnv({ API_SERVICE: { fetch } });
	const resolve = (readOnly: boolean) =>
		grant.resolveHumanMcpSelection(payload, env, {
			audience,
			mcpServerId: "fixture-resource",
			multiOrganization: true,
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
		await expect(resolve(true)).resolves.toMatchObject(cached);
		await expect(resolve(true)).resolves.toMatchObject(cached);
		expect(deferred).toHaveLength(1);
		// The service binding hashes the request asynchronously before fetching.
		await refreshStarted.promise;

		const write = resolve(false);
		await vi.advanceTimersByTimeAsync(3_300);
		await expect(write).resolves.toMatchObject({
			ok: false,
			reason: "grant_check_timeout",
			grantPath: "live_required",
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
			new Request("https://fixture.mcp.tedix.dev/mcp", {
				method: "POST",
				headers: {
					Authorization: "Bearer fixture",
					"Content-Type": "application/json",
					"Mcp-Method": "tools/call",
					"Mcp-Name": "admin_only",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "admin_only", arguments: {} },
				}),
			}),
			createEnv({
				ENVIRONMENT: "production",
				DESCOPE_PROJECT_ID: "Pfixture",
				MCP_URL: "https://mcp.tedix.dev",
				API_SERVICE: {
					fetch: async () =>
						Response.json({ json: { descopeTenantId: "fixture-tenant" } }),
				},
			}),
			{ waitUntil: vi.fn() } as unknown as ExecutionContext,
		);
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({
			error: "insufficient_scope",
			message:
				"Access requires additional permissions. Missing scopes: platform:admin.",
			required_scopes: ["platform:admin"],
			missing_scopes: ["platform:admin"],
			hint: 'Allow the "platform:admin" permission when reconnecting.',
		});
	});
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
			new Request("https://requests.example.test/mcp", {
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
					"MCP-Protocol-Version": "2026-07-28",
					"Mcp-Method": "tools/list",
					"x-tedix-auth-type": tedi ? "service" : "oauth",
					"x-tedix-auth-user-id": tedi ? "tedi-id" : "owner-id",
					"x-tedix-auth-scopes": "mcp:messaging.read",
					...(tedi ? { "x-tedix-auth-tedi-id": "tedi-id" } : {}),
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/list",
					params: {
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
				}),
			}),
			app,
			createEnv({
				API_SERVICE: {
					fetch: async () => Response.json({ json: { skills: [] } }),
				},
			}),
			{ waitUntil: vi.fn() } as unknown as ExecutionContext,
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
	const { headers, params } = bindModernMcpRequest(
		"resources/read",
		{ uri },
		{
			clientName: "tedix-os-widget-proxy",
		},
	);
	const readWidget = () =>
		handleMcpRequest(
			new Request("https://widget-gateway.example.test/mcp", {
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
					...headers,
					"X-Service-Binding": "true",
					"X-Tedix-Browser-Bridge": "true",
					"x-tedix-auth-type": "oauth",
					"x-tedix-auth-user-id": "widget-reader",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "resources/read",
					params,
				}),
			}),
			app,
			createEnv({
				MCP_UI_URL: "https://widgets.example.test",
				API_SERVICE: {
					fetch: async () => Response.json({ json: { skills: [] } }),
				},
			}),
			{ waitUntil: vi.fn() } as unknown as ExecutionContext,
		);
	try {
		for (let display = 0; display < 2; display++) {
			const response = await readWidget();
			expect(response.status, await response.clone().text()).toBe(200);
			expect(await response.json()).toMatchObject({
				result: {
					contents: [{ uri, text: expect.stringContaining("Widget shell") }],
				},
			});
		}
		expect(aggregate).not.toHaveBeenCalled();
		expect(fetchWidget).toHaveBeenCalledTimes(2);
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
	const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
	function request(method: string, target?: string, taskId?: string) {
		return new Request("https://connect.mcp.tedix.dev/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": method,
				"x-tedix-auth-type": "oauth",
				"x-tedix-auth-user-id": "human",
				"x-tedix-auth-org-id": "hosting-org",
				...(target === undefined ? {} : { "X-Tedix-Organization": target }),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params: {
					...(taskId ? { taskId } : {}),
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientCapabilities": {
							extensions: { "io.modelcontextprotocol/tasks": {} },
						},
					},
				},
			}),
		});
	}

	it("rejects an unselected Code Mode default before loading the gateway", async () => {
		const original = request("tools/call");
		const body = (await original.json()) as { params: Record<string, unknown> };
		body.params.name = "code";
		body.params.arguments = {
			code: "async () => codemode.__runtime()",
			organization: "unselected",
		};
		const result = await handleMcpRequest(
			new Request(original.url, {
				method: "POST",
				headers: original.headers,
				body: JSON.stringify(body),
			}),
			connect,
			createEnv(),
			ctx,
			{ organizations: [organization] },
		);
		expect(result.status).toBe(403);
		expect(await result.json()).toMatchObject({
			error: "organization_target_invalid",
		});
	});
	it("returns 400 when the code argument and header name different organizations", async () => {
		const original = request("tools/call", "tedix");
		const body = (await original.json()) as { params: Record<string, unknown> };
		body.params.name = "code";
		body.params.arguments = {
			code: "async () => codemode.__runtime()",
			organization: "other",
		};
		const result = await handleMcpRequest(
			new Request(original.url, {
				method: "POST",
				headers: original.headers,
				body: JSON.stringify(body),
			}),
			connect,
			createEnv(),
			ctx,
			{ organizations: [organization] },
		);
		expect(result.status).toBe(400);
		expect(await result.json()).toEqual({
			error: "organization_target_ambiguous",
		});
	});
	it("requires a verified human grant before compact discovery", async () => {
		const response = await handleMcpRequest(
			request("server/discover", "tedix"),
			connect,
			createEnv(),
			ctx,
			null,
		);
		expect(response.status).toBe(403);
	});
	it("routes an external agent only to its own organization's gateway", async () => {
		const agentRequest = () => {
			const original = request("tools/list");
			const headers = new Headers(original.headers);
			headers.set("x-tedix-auth-type", "external_agent");
			headers.set("x-tedix-auth-org-id", organization.organizationId);
			return new Request(original, { headers });
		};
		await expect(
			handleMcpRequest(agentRequest(), connect, createEnv(), ctx, null),
		).resolves.toMatchObject({ status: 403 });

		resolveGateway.mockClear();
		resolveGateway.mockResolvedValueOnce({
			app: { id: "other", slug: "tedix-unified", organizationId: "other-org" },
			metadata: { mcpConfig: { codeMode: true } },
			tools: [],
		});
		const response = await handleMcpRequest(
			agentRequest(),
			connect,
			createEnv(),
			ctx,
			{ organizations: [organization] },
		);
		expect(resolveGateway).toHaveBeenCalledWith(
			{ type: "subdomain", appSlug: "tedix-unified" },
			expect.anything(),
			ctx,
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
	const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
	const response = await worker.fetch(
		new Request(url, {
			method: "POST",
			headers: {
				Authorization: "Bearer fixture",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "work_get" },
			}),
		}),
		createEnv({
			ENVIRONMENT: "production",
			MCP_URL: "https://mcp.tedix.dev",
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
		{ waitUntil } as unknown as ExecutionContext,
	);
	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({
		error: "delegated_tenant_mismatch",
	});
	for (const [promise] of waitUntil.mock.calls) await promise;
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
		const request = new Request("https://cloud.mcp.tedix.dev/mcp", {
			method: "POST",
			headers: {
				Authorization: "Bearer fixture",
				"X-Tedix-Auth-Local-Demo": "true",
				"MCP-Protocol-Version": "2026-07-28",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "server/discover",
				params: {
					_meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
				},
			}),
		});
		const response = await worker.fetch(
			request,
			createEnv({
				ENVIRONMENT: "production",
				DESCOPE_PROJECT_ID: "Pfixture",
				MCP_URL: "https://mcp.tedix.dev",
			}),
			{ waitUntil: vi.fn() } as unknown as ExecutionContext,
		);
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			error: "human_mcp_resource_not_configured",
		});
	});
});

describe("public ingress configured native catalog", () => {
	it("lists and calls through verified auth, and strips forged capability headers", async () => {
		const { validateAuth } = await import("./auth-helpers");
		const factory = await import("./mcp/server-factory");
		const contextSpy = vi.spyOn(factory, "getAppContext");
		const row = NATIVE_CATALOG_TOOLS[0]!;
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
			const request = new Request(
				"http://localhost:3000/mcp?appSlug=fictional",
				{
					method: "POST",
					headers: {
						Authorization: "Bearer offline-fixture",
						Accept: "application/json, text/event-stream",
						"Content-Type": "application/json",
						"MCP-Protocol-Version": "2026-07-28",
						"Mcp-Method": method,
						...(method === "tools/call" ? { "Mcp-Name": row.toolId } : {}),
						"x-tedix-auth-type": "service",
						"x-tedix-auth-scopes": "mcp:catalog.read platform:admin",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method,
						params: {
							...(method === "tools/call"
								? { name: row.toolId, arguments: { query: "" } }
								: {}),
							_meta: {
								"io.modelcontextprotocol/protocolVersion": "2026-07-28",
								"io.modelcontextprotocol/clientCapabilities": {},
							},
						},
					}),
				},
			);
			return worker.fetch(request, env, {
				waitUntil: (promise: Promise<unknown>) => {
					void promise.catch(() => {});
				},
			} as ExecutionContext);
		}
		try {
			const listed = await invoke("tools/list", ["mcp:catalog.read"]);
			expect(listed.status, await listed.clone().text()).toBe(200);
			expect(await listed.json()).toMatchObject({
				result: {
					tools: expect.arrayContaining([
						expect.objectContaining({ name: row.toolId, title: row.title }),
					]),
				},
			});
			expect(contextSpy).not.toHaveBeenCalled();
			expect(
				api.mock.calls.every(
					(args) =>
						!/getBySlugWithTools|rankDiscovery|skills/.test(
							new URL((args[0] as Request).url).pathname,
						),
				),
			).toBe(true);
			expect(loads).not.toHaveBeenCalled();
			const called = await invoke("tools/call", ["mcp:catalog.read"]);
			expect(called.status, await called.clone().text()).toBe(200);
			const calledBody = (await called.json()) as {
				result: { isError?: boolean; structuredContent: unknown };
			};
			expect(calledBody.result.isError).not.toBe(true);
			expect(calledBody).toMatchObject({
				result: { structuredContent: { results: expect.any(Array) } },
			});
			const count = contextSpy.mock.calls.length;
			const denied = await invoke("tools/call", ["mcp:work.read"]);
			expect(denied.status).toBe(403);
			expect(contextSpy.mock.calls).toHaveLength(count);
			expect(loads).not.toHaveBeenCalled();
		} finally {
			contextSpy.mockRestore();
		}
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
		{ waitUntil: () => {} } as unknown as ExecutionContext,
	);
	expect(response.status).toBe(401);
	expect(apiFetch).not.toHaveBeenCalled();
});
