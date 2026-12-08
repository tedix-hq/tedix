import {
	AppToolSchema,
	McpConfigSchema,
} from "@tedix/api-contract/schemas/app";
import {
	Client,
	StreamableHTTPClientTransport,
	UnauthorizedError,
	type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import {
	bindModernMcpRequest,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import { createGatewayLedgerApi } from "../test/gateway-ledger";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { NATIVE_CATALOG_TOOLS } from "./mcp/native-catalog-tools";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CachedAppData } from "./mcp/server-factory";

import {
	readAggregateActivationEpoch,
	writeAggregateActivationEpoch,
} from "./aggregate-activation-epoch";
import worker from "./index";
import { handleMcpRequest } from "./mcp-request";
import { SIDEBAR_APP_WIDGET_DESCRIPTION } from "./mcp/sidebar-app";
import type { ResolvedApp } from "./resolution";
import {
	resolveAihM2mClientScopeContext,
	resolveHumanMcpSelection,
	validateAuth,
} from "./auth-helpers";

const { resolveGateway } = vi.hoisted(() => ({ resolveGateway: vi.fn() }));

it("records identified, unidentified and refused Poppy door requests", async () => {
	const config = { mcpConfig: { authMode: "public" as const } };
	resolveGateway.mockResolvedValue({
		app: {
			id: "fixture-door",
			slug: "fixture",
			name: "Fixture",
			organizationId: "fixture-org",
			metadata: config,
		},
		metadata: config,
		tools: [],
	});
	const dispatch = vi
		.spyOn(await import("./mcp-request"), "handleMcpRequest")
		.mockImplementation(async () =>
			Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
		);
	try {
		for (const status of [
			"accepted",
			"unidentified",
			"invalid_session",
			"insufficient_scope",
			"version_unsupported",
			"rate_limited",
			"edge_rate_limited",
		]) {
			const allowed = status === "accepted" || status === "unidentified";
			const accessToken = `${btoa(JSON.stringify({ typ: "tedix-poppy-access+jwt" }))}.fixture.signature`;
			const recorded: unknown[] = [];
			const pending: Promise<unknown>[] = [];
			const fetch = vi.fn(async (request: Request) => {
				const { json } = (await request.json()) as { json: unknown };
				if (request.url.includes("osTenant/personalAgentSession")) {
					if (status === "insufficient_scope")
						expect(json).toMatchObject({ accessToken });
					return Response.json({
						json: {
							status,
							...(status === "rate_limited"
								? { verifiedClientId: "https://agent.example/agent.json" }
								: {}),
							...(status === "accepted"
								? {
										identity: {
											clientId: "https://agent.example/agent.json",
											userId: "private-user",
											sessionId: "private-session",
											version: "1.0",
										},
									}
								: {}),
						},
					});
				}
				if (request.url.includes("audit/recordPoppyDoorRequest")) {
					expect(request.headers.get("X-Tedix-Org-Id")).toBe("fixture-org");
					recorded.push(json);
				}
				return Response.json({ json: { success: true } });
			});
			const response = await worker.fetch(
				new Request("https://fixture.mcp.tedix.dev/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"Poppy-Session": "private-token",
						"Poppy-Version": "1.0",
						...(status === "insufficient_scope"
							? { Authorization: `Bearer ${accessToken}` }
							: {}),
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
				}),
				createEnv({
					ENVIRONMENT: "production",
					MCP_URL: "https://mcp.tedix.dev",
					API_SERVICE: { fetch },
					MCP_RATE_LIMITER: {
						limit: async () => ({ success: status !== "edge_rate_limited" }),
					},
				}),
				{
					waitUntil: (promise: Promise<unknown>) => pending.push(promise),
				} as unknown as ExecutionContext,
			);
			await Promise.all(pending);
			expect(response.status).toBe(
				allowed
					? 200
					: status.includes("rate_limited")
						? 429
						: status === "insufficient_scope"
							? 403
							: 400,
			);
			if (status === "insufficient_scope") {
				expect(response.headers.get("WWW-Authenticate")).toBe(
					'Bearer error="insufficient_scope", scope="poppy:mcp"',
				);
				expect(await response.json()).toMatchObject({
					error: "insufficient_scope",
					required_scopes: ["poppy:mcp"],
					missing_scopes: ["poppy:mcp"],
					hint: 'Allow the "poppy:mcp" permission when reconnecting.',
				});
			}
			expect(recorded).toEqual([
				expect.objectContaining({
					appId: "fixture-door",
					client_id:
						status === "accepted" || status === "rate_limited"
							? "https://agent.example/agent.json"
							: "unidentified",
					method: "tools/list",
					refused: allowed
						? null
						: status === "edge_rate_limited"
							? "rate_limited"
							: status === "insufficient_scope"
								? "access_denied"
								: status,
					outcome: allowed ? "success" : "refused",
				}),
			]);
			expect(JSON.stringify(recorded)).not.toContain("private-");
		}
	} finally {
		dispatch.mockRestore();
	}
});
it.each([
	["conversations", "POST", "poppy/conversations", 201],
	[
		"conversations/private-conversation/events?cursor=private-cursor",
		"GET",
		"poppy/conversations/events",
		200,
	],
	["tasks", "GET", "poppy/tasks", 200],
] as const)(
	"records verified and refused Poppy %s traffic without content",
	async (path, method, operation, successStatus) => {
		const config = { mcpConfig: { authMode: "public" as const } };
		resolveGateway.mockResolvedValue({
			app: {
				id: "fixture-door",
				slug: "fixture",
				organizationId: "fixture-org",
				metadata: config,
			},
			metadata: config,
			tools: [],
		});
		for (const refused of [false, true]) {
			const recorded: unknown[] = [];
			const pending: Promise<unknown>[] = [];
			const fetch = vi.fn(async (request: Request) => {
				if (request.url.includes("audit/recordPoppyDoorRequest")) {
					expect(request.headers.get("X-Tedix-Org-Id")).toBe("fixture-org");
					recorded.push(((await request.json()) as { json: unknown }).json);
					return Response.json({ json: { success: true } });
				}
				if (request.url.includes("osTenant/personalAgentConversation"))
					return Response.json({
						json: {
							httpStatus: refused ? 400 : successStatus,
							...(refused
								? {}
								: {
										identity: {
											clientId: "https://buyer.example/agent.json",
											sessionId: "private-session",
										},
									}),
							body: refused
								? { error: "invalid_session" }
								: {
										conversation_id: "private-conversation",
										events: [{ text: "private-message" }],
									},
						},
					});
				if (request.url.includes("osTenant/personalAgentInterfaces"))
					return Response.json({
						json: refused
							? { status: "invalid_session" }
							: {
									status: "accepted",
									identity: {
										clientId: "https://buyer.example/agent.json",
										sessionId: "private-session",
									},
								},
					});
				if (request.url.includes("apps/getBySlugWithTools"))
					return Response.json({
						json: {
							app: {
								id: "fixture-door",
								slug: "fixture",
								organizationId: "fixture-org",
								metadata: config,
							},
							tools: [],
						},
					});
				return Response.json({ json: { success: true } });
			});
			const response = await worker.fetch(
				new Request(`https://fixture.mcp.tedix.dev/mcp/poppy/${path}`, {
					method,
					headers: {
						"Content-Type": "application/json",
						"Poppy-Session": "private-token",
						"Poppy-Version": "1.0",
					},
					...(method === "POST"
						? { body: JSON.stringify({ message: { text: "private-message" } }) }
						: {}),
				}),
				createEnv({
					ENVIRONMENT: "production",
					MCP_URL: "https://mcp.tedix.dev",
					API_SERVICE: { fetch },
				}),
				{
					waitUntil: (promise: Promise<unknown>) => pending.push(promise),
				} as unknown as ExecutionContext,
			);
			await Promise.all(pending);
			expect(response.status).toBe(refused ? 400 : successStatus);
			expect(recorded).toEqual([
				expect.objectContaining({
					appId: "fixture-door",
					client_id: refused
						? "unidentified"
						: "https://buyer.example/agent.json",
					method: operation,
					tool: null,
					refused: refused ? "invalid_session" : null,
					outcome: refused ? "refused" : "success",
					httpStatus: refused ? 400 : successStatus,
				}),
			]);
			expect(JSON.stringify(recorded)).not.toContain("private-");
		}
	},
);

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
	resolveAihM2mClientScopeContext: vi.fn(async () => null),
}));

function createEnv(overrides: Record<string, unknown> = {}) {
	return {
		...overrides,
	} as unknown as CloudflareEnv;
}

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

it("polls a workflow's exact tedi task without loading the gateway catalog", async () => {
	const taskId = "tedi:fixture-tedi:run-1";
	const gateway: ResolvedApp = {
		app: {
			id: "fixture-gateway",
			slug: "fixture-unified",
			name: "Fixture gateway",
			domain: null,
			organizationId: "fixture-org",
		},
		metadata: {
			mcpConfig: McpConfigSchema.parse({
				codeMode: true,
				aggregateApps: [{ slug: "fixture-app" }],
			}),
		},
		tools: [],
	};
	const context = vi.spyOn(
		await import("./mcp/server-factory"),
		"getAppContext",
	);
	const fetch = vi.fn(async (request: Request) => {
		expect(request.url).toContain("cognitiveRuntime/listEvents");
		expect(request.headers.get("X-Tedix-Org-Id")).toBe("fixture-org");
		expect(request.headers.get("X-Tedix-Tedi-Scopes")).toBe("tedis:read");
		expect(await request.json()).toMatchObject({
			json: { tediId: "fixture-tedi", runId: "run-1" },
		});
		return Response.json({
			json: {
				events: [
					{
						kind: "run.completed",
						runId: "run-1",
						createdAt: "2026-12-01T00:00:00Z",
					},
				],
			},
		});
	});
	try {
		const poll = bindModernMcpRequest(
			"tasks/get",
			{ taskId },
			{
				clientName: "tedix-skill-runtime",
				clientCapabilities: { extensions: { [MCP_TASKS_EXTENSION]: {} } },
			},
		);
		const response = await handleMcpRequest(
			new Request("https://fixture-unified.mcp.tedix.dev/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					...poll.headers,
					"X-Tedix-Auth-Type": "service",
					"X-Tedix-Auth-Org-Id": "fixture-org",
					"X-Tedix-Auth-Tedi-Id": "fixture-tedi",
					"X-Tedix-Skill-Run-Id": "fixture-skill-run",
					"X-Tedix-Workflow-Tedi-Task-Id": taskId,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tasks/get",
					params: poll.params,
				}),
			}),
			gateway,
			createEnv({ API_SERVICE: { fetch } }),
			{ waitUntil: vi.fn() } as unknown as ExecutionContext,
		);
		expect(await response.json()).toMatchObject({
			result: { taskId, status: "completed" },
		});
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(context).not.toHaveBeenCalled();
	} finally {
		context.mockRestore();
	}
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
				params: { name: "heartbeat_work_item_attempt", arguments: {} },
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
	[
		"unregistered machine client without the resource audience",
		"mismatch",
		false,
		401,
	],
	["registered machine client", "mismatch", true, 403],
	[
		"unregistered machine client with the resource audience",
		"match",
		false,
		403,
	],
	["audience-validated tedi access key", undefined, false, 403],
] as const)(
	"checks direct tedi binding: %s",
	async (_, outcome, registered, status) => {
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
			payload: {
				iss: "Pfixture",
				exp: 2000000000,
				tediId: "fixture-tedi",
				entityType: "tedi",
				descopeUserId: "fixture-user",
			},
			...(outcome ? { m2mAudience: { outcome, issuerShape: "current" } } : {}),
		});
		vi.mocked(resolveAihM2mClientScopeContext).mockResolvedValueOnce(
			registered
				? {
						clientId: "fixture-client",
						clientRecordId: "fixture-record",
						scopes: [],
						tags: [],
					}
				: null,
		);
		const profile = vi
			.spyOn(await import("./tedi-profile-auth"), "resolveTediProfileAuth")
			.mockResolvedValue({ status: "missing" });
		try {
			const response = await worker.fetch(
				new Request("https://fixture.mcp.tedix.dev/mcp", {
					method: "POST",
					headers: {
						Authorization: "Bearer fixture",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
				}),
				createEnv({
					ENVIRONMENT: "production",
					DESCOPE_PROJECT_ID: "Pfixture",
					MCP_URL: "https://mcp.tedix.dev",
				}),
				{ waitUntil: vi.fn() } as unknown as ExecutionContext,
			);
			expect(response.status).toBe(status);
			if (status === 401) {
				expect(await response.json()).toMatchObject({ error: "invalid_token" });
				expect(profile).not.toHaveBeenCalled();
			} else {
				expect(await response.json()).toMatchObject({ error: "tedi_inactive" });
				expect(profile).toHaveBeenCalledWith(expect.anything(), "fixture-tedi");
			}
		} finally {
			profile.mockRestore();
		}
	},
);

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

describe("event extension discovery", () => {
	it.each([
		[true, true, true],
		[false, true, false],
		[true, false, false],
	])(
		"requires app opt-in (%s) and subscription binding (%s)",
		async (interactionEvents, binding, advertised) => {
			const response = await handleMcpRequest(
				new Request("https://example.mcp.test/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"MCP-Protocol-Version": "2026-07-28",
						"Mcp-Method": "server/discover",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "server/discover",
						params: {
							_meta: {
								"io.modelcontextprotocol/protocolVersion": "2026-07-28",
								"io.modelcontextprotocol/clientCapabilities": {},
							},
						},
					}),
				}),
				{
					app: { id: "fixture", slug: "fixture", name: "Fixture" },
					metadata: { mcpConfig: { codeMode: true, interactionEvents } },
					tools: [],
				} as never,
				createEnv(binding ? { MCP_SUBSCRIPTIONS: {} } : {}),
				{ waitUntil: vi.fn() } as unknown as ExecutionContext,
			);
			const { result } = (await response.json()) as {
				result: {
					capabilities: Record<string, unknown> & {
						extensions: Record<string, unknown>;
					};
				};
			};
			expect(response.status).toBe(200);
			expect(Object.hasOwn(result.capabilities, "events")).toBe(advertised);
			expect(
				Object.hasOwn(
					result.capabilities.extensions,
					"io.modelcontextprotocol/events",
				),
			).toBe(advertised);
		},
	);
});

describe("aggregate activation epoch revision plane", () => {
	it("prefers the KV Instant pointer without reading the R2 fallback", async () => {
		const instantGet = vi.fn(async () => "instant-epoch");
		const r2Get = vi.fn(async () => new Response("r2-epoch"));
		const env = createEnv({
			AGGREGATE_EPOCH_KV: { get: instantGet },
			AGGREGATE_CACHE: { get: r2Get },
		});

		await expect(readAggregateActivationEpoch(env)).resolves.toEqual({
			value: "instant-epoch",
			cacheable: true,
		});
		expect(instantGet).toHaveBeenCalledWith("aggregate-activation/v1/current");
		expect(r2Get).not.toHaveBeenCalled();
	});

	it.each([
		["missing", async () => null],
		["invalid", async () => "bad\nepoch"],
		["unavailable", async () => Promise.reject(new Error("private detail"))],
	])("falls back to R2 when KV Instant is %s", async (_case, getInstant) => {
		const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
		const r2Get = vi.fn(async () => new Response("r2-fallback-epoch"));
		const env = createEnv({
			AGGREGATE_EPOCH_KV: { get: vi.fn(getInstant) },
			AGGREGATE_CACHE: { get: r2Get },
		});

		await expect(readAggregateActivationEpoch(env)).resolves.toEqual({
			value: "r2-fallback-epoch",
			cacheable: true,
		});
		expect(r2Get).toHaveBeenCalledWith("aggregate-activation/v1/current");
		expect(JSON.stringify(warnings.mock.calls)).not.toContain("private detail");
		warnings.mockRestore();
	});

	it("writes the pointer to KV Instant and R2 before snapshots are purged", async () => {
		const instantPut = vi.fn(async () => undefined);
		const r2Put = vi.fn(async () => undefined);
		const env = createEnv({
			AGGREGATE_EPOCH_KV: { put: instantPut },
			AGGREGATE_CACHE: { put: r2Put },
		});

		await writeAggregateActivationEpoch(env, "next-epoch");

		expect(instantPut).toHaveBeenCalledWith(
			"aggregate-activation/v1/current",
			"next-epoch",
		);
		expect(r2Put).toHaveBeenCalledWith(
			"aggregate-activation/v1/current",
			"next-epoch",
		);
	});

	it("removes an old Instant pointer and keeps the R2 fallback when its write fails", async () => {
		const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
		const instantDelete = vi.fn(async () => undefined);
		const r2Put = vi.fn(async () => undefined);
		const env = createEnv({
			AGGREGATE_EPOCH_KV: {
				put: vi.fn(async () => Promise.reject(new Error("private detail"))),
				delete: instantDelete,
			},
			AGGREGATE_CACHE: { put: r2Put },
		});

		await expect(
			writeAggregateActivationEpoch(env, "fallback-epoch"),
		).resolves.toBeUndefined();
		expect(r2Put).toHaveBeenCalledWith(
			"aggregate-activation/v1/current",
			"fallback-epoch",
		);
		expect(instantDelete).toHaveBeenCalledWith(
			"aggregate-activation/v1/current",
		);
		expect(JSON.stringify(warnings.mock.calls)).not.toContain("private detail");
		warnings.mockRestore();
	});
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
	it.each([
		'async () => { const query = "read"; return discover.search({ query }); }',
		'async () => { const options = { query: "read" }; return discover.search(options); }',
		'async () => { const d = discover; return d.search({ query: "read" }); }',
		'async () => { await discover.search({ query: "read" }); return globalThis["acme"]["read"]({}); }',
	])("never falls back to full catalog hydration for %s", async (code) => {
		const aggregate = await import("./aggregate-surface");
		const factory = await import("./mcp/server-factory");
		const build = vi
			.spyOn(aggregate, "aggregateAndPrefixTools")
			.mockResolvedValue({
				tools: [],
				resources: [],
				resourceTemplates: [],
				prompts: [],
			});
		const context = vi
			.spyOn(factory, "getAppContext")
			.mockResolvedValue(connect);
		const pending: Promise<unknown>[] = [];
		try {
			const original = request("tools/call");
			const headers = new Headers(original.headers);
			headers.set("Mcp-Name", "code");
			const body = (await original.json()) as {
				params: Record<string, unknown>;
			};
			Object.assign(body.params, { name: "code", arguments: { code } });
			const response = await handleMcpRequest(
				new Request(original.url, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
				}),
				connect,
				createEnv({ AGGREGATE_CACHE: { get: async () => null } }),
				{
					waitUntil: (job: Promise<unknown>) => {
						pending.push(job);
					},
				} as ExecutionContext,
				{
					organizations: [
						organization,
						{
							...organization,
							organizationId: "org-other",
							gatewaySlug: "other-unified",
						},
					],
				},
			);
			expect(response.status, await response.clone().text()).toBe(503);
			expect(response.headers.get("Retry-After")).toBeTruthy();
			await Promise.all(pending);
			expect(build).toHaveBeenCalledTimes(2);
			expect(build.mock.calls.every(([entries]) => entries.length === 1)).toBe(
				true,
			);
		} finally {
			build.mockRestore();
			context.mockRestore();
		}
	});

	it("lists and calls configured discovery only in the selected Connect organization", async () => {
		// The selected gateway stores no catalog rows; it builds the pair itself.
		const row = NATIVE_CATALOG_TOOLS[0]!;
		resolveGateway.mockResolvedValue({
			app: {
				id: "fictional-gateway",
				slug: "tedix-unified",
				name: "Fictional",
				organizationId: "org-id",
			},
			metadata: {
				mcpConfig: {
					codeMode: true,
					authMode: "authenticated",
					enforcePolicies: false,
				},
			},
			tools: [],
		});
		const env = createEnv({
			API_SERVICE: {
				fetch: async () => Response.json({ json: { skills: [] } }),
			},
		});
		for (const method of ["tools/list", "tools/call"]) {
			for (const target of ["tedix", "unselected"]) {
				const original = request(method, target);
				const headers = new Headers(original.headers);
				headers.set("Accept", "application/json, text/event-stream");
				headers.set("x-tedix-auth-scopes", "mcp:catalog.read");
				if (method === "tools/call") headers.set("Mcp-Name", row.toolId);
				const body = (await original.json()) as {
					params: Record<string, unknown>;
				};
				if (method === "tools/call")
					Object.assign(body.params, {
						name: row.toolId,
						arguments: { query: "" },
					});
				const response = await handleMcpRequest(
					new Request(original.url, {
						method: "POST",
						headers,
						body: JSON.stringify(body),
					}),
					connect,
					env,
					ctx,
					{ organizations: [organization] },
				);
				expect(response.status, await response.clone().text()).toBe(
					target === "tedix" ? 200 : 403,
				);
				if (target === "tedix") {
					const result = (await response.json()) as {
						result: Record<string, unknown>;
					};
					expect(result.result.isError).not.toBe(true);
					if (method === "tools/list")
						expect(JSON.stringify(result)).toContain(row.toolId);
					else {
						expect(result.result.structuredContent).toBeDefined();
						expect(result.result._meta).toMatchObject({
							"com.tedix/timings": {
								unit: "ms",
								catalogResolution: expect.any(Number),
								policy: expect.any(Number),
								handler: expect.any(Number),
								persistence: expect.any(Number),
								total: expect.any(Number),
							},
						});
					}
				}
			}
		}
	});
	it("uses verified Worker.fetch ingress for configured selected-org catalog list and call", async () => {
		const { validateAuth } = await import("./auth-helpers");
		const factory = await import("./mcp/server-factory");
		const contextSpy = vi.spyOn(factory, "getAppContext");
		const row = NATIVE_CATALOG_TOOLS[0]!;
		const selected = {
			app: {
				id: "fictional-selected-gateway",
				slug: "tedix-unified",
				name: "Fictional selected gateway",
				organizationId: "org-id",
			},
			metadata: {
				mcpConfig: {
					codeMode: true,
					authMode: "authenticated",
					enforcePolicies: false,
				},
			},
			tools: [],
		};
		resolveGateway.mockImplementation(
			async ({ appSlug }: { appSlug: string }) =>
				appSlug === "connect"
					? {
							app: {
								id: "fictional-connect",
								slug: "connect",
								name: "Fictional Connect",
								organizationId: "hosting-org",
							},
							metadata: {
								mcpConfig: {
									codeMode: true,
									multiOrgConsent: true,
									authMode: "authenticated",
									descopeResourceId: "fictional-connect-resource",
									enforcePolicies: false,
								},
							},
							tools: [],
						}
					: selected,
		);
		const loads = vi.fn(() => {
			throw new Error("Loader forbidden");
		});
		const env = createEnv({
			ENVIRONMENT: "production",
			DESCOPE_PROJECT_ID: "Pfixture",
			MCP_URL: "https://mcp.tedix.dev",
			API_SERVICE: {
				fetch: async () =>
					Response.json({ json: { skills: [], descopeTenantId: "org_tedix" } }),
			},
			LOADER: { load: loads, get: loads },
		});
		try {
			for (const command of [
				"tools/list",
				"tools/call",
				"get_info",
				"code-payment",
				"code-payment-meta",
			]) {
				const method =
					command === "get_info" || command.startsWith("code-payment")
						? "tools/call"
						: command;
				for (const target of ["tedix", "unselected"]) {
					vi.mocked(validateAuth).mockResolvedValueOnce({
						type: "oauth",
						userId: "human",
						organizationId: "hosting-org",
						scopes: ["mcp:catalog.read"],
						payload: {
							sub: "human",
							dct: "org_tedix",
							exp: 2000000000,
							iss: "fictional-issuer",
						},
					});
					const original = request(method, target);
					const headers = new Headers(original.headers);
					headers.set("Authorization", "Bearer offline-fixture");
					headers.set("Accept", "application/json, text/event-stream");
					// Caller-supplied headers must not replace the authenticated selection.
					headers.set("x-tedix-auth-org-id", "unselected-org");
					headers.set("x-tedix-auth-type", "service");
					if (method === "tools/call")
						headers.set(
							"Mcp-Name",
							command.startsWith("code-payment")
								? "code"
								: command === "get_info"
									? "get_info"
									: row.toolId,
						);
					const body = (await original.json()) as {
						params: Record<string, unknown>;
					};
					if (method === "tools/call")
						Object.assign(body.params, {
							name: command.startsWith("code-payment")
								? "code"
								: command === "get_info"
									? "get_info"
									: row.toolId,
							arguments: command.startsWith("code-payment")
								? {
										code: "async () => 1",
										...(command === "code-payment"
											? { payment: "offline-rejection-probe" }
											: {}),
									}
								: command === "get_info"
									? {}
									: { query: "" },
						});
					if (command === "code-payment-meta")
						(body.params._meta as Record<string, unknown>)["x402/payment"] =
							"offline-rejection-probe";
					const previousContexts = contextSpy.mock.calls.length;
					const response = await worker.fetch(
						new Request(original.url, {
							method: "POST",
							headers,
							body: JSON.stringify(body),
						}),
						env,
						ctx,
					);
					const value = (await response.json()) as {
						result?: {
							tools?: { name: string }[];
							isError?: boolean;
							structuredContent?: unknown;
						};
						error?: string;
					};
					expect(response.status, JSON.stringify(value)).toBe(
						target === "tedix" ? 200 : 403,
					);
					if (target === "tedix") {
						if (command.startsWith("code-payment")) {
							expect(
								value.result?.isError === true || value.error !== undefined,
								JSON.stringify(value),
							).toBe(true);
							expect(JSON.stringify(value)).toMatch(/payment/i);
							continue;
						}
						if (command === "get_info")
							expect(value).toMatchObject({
								result: {
									structuredContent: {
										nativeContext: {
											appId: "fictional-selected-gateway",
											organizationId: "org-id",
											actor: { authType: "oauth" },
										},
										nativeCatalog: {
											status: "usable",
											search: { name: row.toolId },
											describe: { name: "get_native_tool_schema" },
										},
									},
								},
							});
						expect(value.result?.isError).not.toBe(true);
						if (method === "tools/list") {
							expect(value.result?.tools?.map((tool) => tool.name)).toContain(
								row.toolId,
							);
							const code = value.result?.tools?.find(
								(tool) => tool.name === "code",
							) as unknown as { inputSchema: { properties: object } };
							expect(code.inputSchema.properties).not.toHaveProperty("payment");
						} else expect(value.result?.structuredContent).toBeDefined();
					} else {
						expect(value.error).toBe("organization_target_invalid");
						expect(JSON.stringify(value)).not.toContain(row.toolId);
						expect(contextSpy.mock.calls).toHaveLength(previousContexts);
					}
				}
			}
			expect(loads).not.toHaveBeenCalled();
		} finally {
			contextSpy.mockRestore();
		}
	});
	it("serves legacy initialization and listing through Connect's full SDK path", async () => {
		resolveGateway.mockResolvedValue({
			app: {
				id: "legacy-gateway",
				slug: "tedix-unified",
				name: "Legacy gateway",
				organizationId: "org-id",
			},
			metadata: {
				mcpConfig: {
					codeMode: true,
					authMode: "authenticated",
					enforcePolicies: false,
				},
			},
			tools: [],
		});
		for (const method of [
			"initialize",
			"tools/list",
			"notifications/initialized",
		]) {
			const response = await handleMcpRequest(
				new Request("https://connect.mcp.tedix.dev/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
						...(method === "initialize"
							? {}
							: { "MCP-Protocol-Version": "2025-11-25" }),
						"x-tedix-auth-type": "oauth",
						"x-tedix-auth-user-id": "human",
						"x-tedix-auth-org-id": "hosting-org",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						...(method.startsWith("notifications/") ? {} : { id: 0 }),
						method,
						...(method === "initialize"
							? {
									params: {
										protocolVersion: "2025-11-25",
										capabilities: {},
										clientInfo: { name: "claude-code", version: "2.1.304" },
									},
								}
							: {}),
					}),
				}),
				connect,
				createEnv({
					API_SERVICE: {
						fetch: async () =>
							Response.json({
								json: { skills: [], descopeTenantId: "org_tedix" },
							}),
					},
				}),
				ctx,
				{ organizations: [organization] },
			);
			expect(response.status, await response.clone().text()).toBe(
				method.startsWith("notifications/") ? 202 : 200,
			);
			if (method === "notifications/initialized") continue;
			const body = (await response.json()) as {
				result: {
					protocolVersion?: string;
					tools?: { name: string }[];
					resultType?: string;
				};
			};
			if (method === "initialize")
				expect(body.result.protocolVersion).toBe("2025-11-25");
			// Code Mode lists no bootstrap helpers; this fixture gateway has no
			// visible inner tools, so `code` itself is withheld too.
			else expect(body.result.tools?.map((t) => t.name)).toEqual([]);
		}
	});
	it.each(["server/discover", "tools/list"])(
		"routes %s to the selected gateway before compact responses",
		async (method) => {
			const gatewaySlug = "selected-gateway";
			resolveGateway.mockResolvedValue({
				app: {
					id: "gateway",
					slug: gatewaySlug,
					name: "Tedix",
					organizationId: "org-id",
				},
				metadata: {
					mcpConfig: {
						codeMode: true,
						authMode: "authenticated",
						enforcePolicies: false,
					},
				},
				tools: [],
			});
			const response = await handleMcpRequest(
				request(method, gatewaySlug),
				connect,
				createEnv(),
				ctx,
				{ organizations: [{ ...organization, gatewaySlug }] },
			);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				result: Record<string, unknown>;
			};
			if (method === "server/discover") {
				expect(body.result).toMatchObject({
					supportedVersions: expect.arrayContaining([
						"2026-07-28",
						"2025-11-25",
					]),
					capabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } },
					_meta: {
						"io.modelcontextprotocol/serverInfo": { name: "Tedix MCP" },
					},
				});
			} else {
				expect(body.result).toMatchObject({
					_meta: {
						"io.modelcontextprotocol/serverInfo": { name: "Tedix MCP" },
					},
				});
			}
		},
	);
	it.each(["server/discover", "tools/list"])(
		"rejects an unselected organization before %s",
		async (method) => {
			resolveGateway.mockClear();
			const response = await handleMcpRequest(
				request(method, "unselected"),
				connect,
				createEnv(),
				ctx,
				{ organizations: [organization] },
			);
			expect(response.status).toBe(403);
			expect(await response.json()).toEqual(
				expect.objectContaining({ error: "organization_target_invalid" }),
			);
			expect(resolveGateway).not.toHaveBeenCalled();
		},
	);
	it.each([
		[true, true],
		[true, false],
		[false, true],
	])(
		"lists compact tools on untargeted Connect without hydrating scoped widgets (%s, %s)",
		async (supportsApps, optIn) => {
			const factory = await import("./mcp/server-factory");
			const contextSpy = vi
				.spyOn(factory, "getAppContext")
				.mockRejectedValue(new Error("selected organization catalog required"));
			try {
				const original = request("tools/list");
				const body = (await original.json()) as {
					params: { _meta: Record<string, unknown> };
				};
				body.params._meta["io.modelcontextprotocol/clientCapabilities"] =
					supportsApps
						? {
								extensions: {
									"io.modelcontextprotocol/ui": {
										mimeTypes: ["text/html;profile=mcp-app"],
									},
								},
							}
						: {};
				const response = handleMcpRequest(
					new Request(original.url, {
						method: "POST",
						headers: original.headers,
						body: JSON.stringify(body),
					}),
					optIn
						? ({
								...(connect as object),
								metadata: {
									mcpConfig: {
										codeMode: true,
										multiOrgConsent: true,
										codeModeNativeTools: ["acme_unified_tedix__show_deck"],
									},
								},
							} as never)
						: connect,
					createEnv(),
					ctx,
					{ organizations: [organization] },
				);
				// Connect has no single-organization registry to list scoped
				// widgets from, so an Apps declaration and opt-in do not hydrate.
				expect((await response).status).toBe(200);
				expect(contextSpy).not.toHaveBeenCalled();
			} finally {
				contextSpy.mockRestore();
			}
		},
	);

	it("advertises Tasks on untargeted Connect without hydrating tools", async () => {
		const response = await handleMcpRequest(
			request("server/discover"),
			connect,
			createEnv(),
			ctx,
			{ organizations: [organization] },
		);
		const body = (await response.json()) as {
			result: {
				capabilities: { extensions: Record<string, unknown> };
				instructions: string;
			};
		};
		expect(body.result.instructions).toContain(
			'Default Connect organization: "tedix";',
		);
		expect(body.result.capabilities.extensions).toHaveProperty(
			"io.modelcontextprotocol/tasks",
		);
	});
	it.each([
		{ asyncTool: true, organizationId: "fixture-org", errorCode: -32_602 },
		{ asyncTool: false, organizationId: "fixture-org", errorCode: -32_601 },
		{ asyncTool: true, organizationId: undefined, errorCode: -32_601 },
	])(
		"matches direct Tasks discovery to dispatch ($asyncTool, $organizationId)",
		async ({ asyncTool, organizationId, errorCode }) => {
			const gateway: ResolvedApp = {
				app: {
					id: `fixture-tasks-${asyncTool}-${organizationId}`,
					slug: "fixture-tasks",
					name: "Fixture Tasks",
					domain: null,
					organizationId,
				},
				metadata: { mcpConfig: McpConfigSchema.parse({ codeMode: true }) },
				tools: asyncTool
					? [
							AppToolSchema.parse({
								...NATIVE_CATALOG_TOOLS[0],
								config: { _asyncTask: true },
							}),
						]
					: [],
			};
			const context = vi.spyOn(
				await import("./mcp/server-factory"),
				"getAppContext",
			);
			const { McpTaskError } = await import("@tedix/mcp-shared/tasks");
			const taskId = "generic-unknown";
			const read = vi
				.spyOn(await import("./mcp/generic-task-store"), "getGenericTaskState")
				.mockRejectedValue(McpTaskError.notFound(taskId));
			const env = createEnv({
				API_SERVICE: {
					fetch: async () => Response.json({ json: { skills: [] } }),
				},
			});
			function directRequest(method: string, taskId?: string) {
				const original = request(method, undefined, taskId);
				original.headers.set("Accept", "application/json, text/event-stream");
				original.headers.delete("x-tedix-auth-org-id");
				return new Request("https://fixture-tasks.mcp.tedix.dev/mcp", original);
			}
			try {
				const discover = await handleMcpRequest(
					directRequest("server/discover"),
					gateway,
					env,
					ctx,
				);
				expect(discover.status).toBe(200);
				const body = (await discover.json()) as {
					result: { capabilities: { extensions: Record<string, unknown> } };
				};
				const supportsTasks = asyncTool && Boolean(organizationId);
				expect(
					"io.modelcontextprotocol/tasks" in
						body.result.capabilities.extensions,
				).toBe(supportsTasks);
				expect(context).not.toHaveBeenCalled();
				const poll = await handleMcpRequest(
					directRequest("tasks/get", taskId),
					gateway,
					env,
					ctx,
				);
				expect(await poll.json()).toMatchObject({ error: { code: errorCode } });
				if (supportsTasks)
					expect(read.mock.calls[0]?.slice(1, 4)).toEqual([
						taskId,
						organizationId,
						"human",
					]);
				else expect(read).not.toHaveBeenCalled();
			} finally {
				context.mockRestore();
				read.mockRestore();
			}
		},
	);
	it("serves task get, update and cancel on Connect under the selected organization", async () => {
		const store = await import("./mcp/generic-task-store");
		const { McpTaskError } = await import("@tedix/mcp-shared/tasks");
		const state = {
			taskId: "generic-owned",
			status: "working" as const,
			createdAt: "2026-01-01T00:00:00Z",
			lastUpdatedAt: "2026-01-01T00:00:00Z",
			ttlMs: null,
		};
		const read = vi
			.spyOn(store, "getGenericTaskState")
			.mockImplementation(async (_env, taskId, orgId, userId) => {
				if (
					taskId !== state.taskId ||
					orgId !== organization.organizationId ||
					userId !== "human"
				)
					throw McpTaskError.notFound(taskId);
				return state;
			});
		const update = vi
			.spyOn(store, "updateGenericTaskInput")
			.mockResolvedValue(undefined);
		const cancel = vi
			.spyOn(store, "cancelGenericTask")
			.mockResolvedValue({ ...state, status: "cancelled" });
		try {
			for (const taskId of [state.taskId, "generic-foreign"]) {
				for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
					const original = request(method, "tedix");
					original.headers.set("Accept", "application/json, text/event-stream");
					const body = (await original.json()) as {
						params: Record<string, unknown>;
					};
					Object.assign(body.params, {
						taskId,
						inputResponses: { answer: "yes" },
					});
					const response = await handleMcpRequest(
						new Request(original.url, {
							method: "POST",
							headers: original.headers,
							body: JSON.stringify(body),
						}),
						connect,
						createEnv({
							API_SERVICE: {
								fetch: async () => Response.json({ json: { skills: [] } }),
							},
						}),
						ctx,
						{ organizations: [organization] },
					);
					const value = (await response.json()) as {
						error?: { code: number };
						result?: { taskId: string; resultType: string };
					};
					if (taskId === state.taskId) {
						expect(value.error).toBeUndefined();
						if (method === "tasks/get")
							expect(value.result?.taskId).toBe(taskId);
						else expect(value.result?.resultType).toBe("complete");
					} else expect(value.error?.code).toBe(-32_602);
				}
			}
			expect(update).toHaveBeenCalledTimes(1);
			expect(cancel).toHaveBeenCalledTimes(1);
		} finally {
			read.mockRestore();
			update.mockRestore();
			cancel.mockRestore();
		}
	});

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
	it.each(["tedix", "unselected"])(
		"routes the public fetch path for target %s before discovery",
		async (target) => {
			resolveGateway.mockImplementation(
				async ({ appSlug }: { appSlug: string }) =>
					appSlug === "connect"
						? {
								app: {
									id: "connect",
									slug: "connect",
									name: "Tedix Connect",
									organizationId: "hosting-org",
								},
								metadata: {
									mcpConfig: {
										codeMode: true,
										multiOrgConsent: true,
										authMode: "authenticated",
										descopeResourceId: "connect-resource",
										enforcePolicies: false,
									},
								},
								tools: [],
							}
						: {
								app: {
									id: "gateway",
									slug: "tedix-unified",
									name: "Tedix",
									organizationId: "org-id",
								},
								metadata: {
									mcpConfig: {
										codeMode: true,
										authMode: "authenticated",
										enforcePolicies: false,
									},
								},
								tools: [],
							},
			);
			const original = request("server/discover", target);
			const headers = new Headers(original.headers);
			headers.set("Authorization", "Bearer fixture");
			headers.set("X-API-Key", "sk_fictional_redundant");
			const response = await worker.fetch(
				new Request(original, { headers }),
				createEnv({
					ENVIRONMENT: "production",
					DESCOPE_PROJECT_ID: "Pfixture",
					MCP_URL: "https://mcp.tedix.dev",
				}),
				ctx,
			);
			const forwardedToAuth = vi.mocked(validateAuth).mock.calls.at(-1)![0];
			expect(forwardedToAuth.headers.get("Authorization")).toBe(
				"Bearer fixture",
			);
			expect(forwardedToAuth.headers.has("X-API-Key")).toBe(false);
			const body = await response.json();
			expect(response.status, JSON.stringify(body)).toBe(
				target === "tedix" ? 200 : 403,
			);
			if (target === "tedix")
				expect(body).toMatchObject({
					result: {
						capabilities: {
							extensions: { "io.modelcontextprotocol/tasks": {} },
						},
					},
				});
			else expect(body).toMatchObject({ error: "organization_target_invalid" });
		},
	);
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

	it.each([
		["consent_obsolete", 401],
		["provider_consent_missing", 401],
		["client_not_registered", 403],
		["client_not_allowed", 403],
		["membership_missing", 403],
		["scope_missing", 403],
		["selection_mismatch", 403],
		["provider_unavailable", 503],
		["failed_binding", 503],
	] as const)(
		"returns the correct OAuth response for %s at /mcp",
		async (reason, status) => {
			const actual =
				await vi.importActual<typeof import("./auth-helpers")>(
					"./auth-helpers",
				);
			vi.mocked(resolveHumanMcpSelection).mockImplementationOnce(
				actual.resolveHumanMcpSelection,
			);
			resolveGateway.mockResolvedValueOnce({
				app: {
					id: "connect",
					slug: "connect",
					name: "Tedix Connect",
					organizationId: "hosting-org",
				},
				tools: [],
				metadata: {
					mcpConfig: {
						codeMode: true,
						multiOrgConsent: true,
						authMode: "authenticated",
						descopeResourceId: "connect-resource",
					},
				},
			});
			vi.mocked(validateAuth).mockResolvedValueOnce({
				type: "oauth",
				userId: "human",
				organizationId: "hosting-org",
				scopes: ["mcp:apps.read"],
				payload: {
					sub: "human",
					exp: 4_000_000_000,
					iss: "https://issuer.example",
					azp: "verified-client",
					aud: "https://connect.mcp.tedix.dev/mcp",
					token_type: "access_token",
					dci: "oauth-consent",
					tedixConsentRevision: "00000000-0000-4000-8000-000000000001",
					tedixSelectedOrganizations: ["org_tedix"],
					scope: "mcp:apps.read",
				},
			});
			const original = request("server/discover");
			const headers = new Headers(original.headers);
			headers.set("Authorization", "Bearer fixture");
			const response = await worker.fetch(
				new Request(original, { headers }),
				createEnv({
					ENVIRONMENT: "production",
					DESCOPE_PROJECT_ID: "Pfixture",
					MCP_URL: "https://mcp.tedix.dev",
					API_SERVICE: {
						fetch: vi.fn(async () => {
							if (reason === "failed_binding") throw new Error("binding down");
							return Response.json({
								json: { allowed: false, organizations: [], reason },
							});
						}),
					},
				}),
				ctx,
			);
			expect(response.status).toBe(status);
			expect(response.headers.get("WWW-Authenticate")).toBe(
				status === 401
					? 'Bearer resource_metadata="https://connect.mcp.tedix.dev/.well-known/oauth-protected-resource", error="invalid_token"'
					: null,
			);
			expect(response.headers.get("Retry-After")).toBe(
				status === 503 ? "5" : null,
			);
			const body = await response.json();
			if (status === 503) {
				expect(body).not.toHaveProperty("hint");
			} else {
				expect(body).toMatchObject({
					error: status === 401 ? "invalid_token" : "human_mcp_grant_invalid",
					message: expect.any(String),
					required_scopes: [],
					missing_scopes: [],
					hint: expect.any(String),
					reason,
				});
			}
		},
	);
});

describe("credential-free local MCP resource boundary", () => {
	it.each([false, true])(
		"keeps tenant matching after verified local authentication (wrong tenant %s)",
		async (wrongTenant) => {
			const { validateAuth } = await import("./auth-helpers");
			const actual =
				await vi.importActual<typeof import("./auth-helpers")>(
					"./auth-helpers",
				);
			const env = createEnv({
				ENVIRONMENT: "development",
				DESCOPE_PROJECT_ID: "local-development-disabled",
				MCP_URL: "http://localhost:3000",
				API_SERVICE: {
					fetch: vi.fn(async () =>
						Response.json({
							json: {
								descopeTenantId: wrongTenant
									? "other-tenant"
									: "personal_local-demo-owner",
							},
						}),
					),
				},
			});
			const request = new Request(
				"http://localhost:3000/mcp?appSlug=demo-unified",
				{
					method: "POST",
					headers: {
						Authorization: "Bearer tedix-local-demo",
						"Content-Type": "application/json",
						"MCP-Protocol-Version": "2026-07-28",
						"Mcp-Method": "server/discover",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "server/discover",
						params: {
							_meta: {
								"io.modelcontextprotocol/protocolVersion": "2026-07-28",
								"io.modelcontextprotocol/clientCapabilities": {},
								"io.modelcontextprotocol/clientInfo": {
									name: "local-proof",
									version: "1",
								},
							},
						},
					}),
				},
			);
			vi.mocked(validateAuth).mockResolvedValueOnce(
				await actual.validateAuth(request, env),
			);
			resolveGateway.mockResolvedValue({
				app: {
					id: "local-app",
					slug: "demo-unified",
					name: "Local",
					organizationId: wrongTenant
						? "wrong-local-org"
						: "matching-local-org",
				},
				metadata: {
					mcpConfig: {
						codeMode: true,
						authMode: "authenticated",
						enforcePolicies: false,
					},
				},
				tools: [],
			});
			const response = await worker.fetch(request, env, {
				waitUntil: vi.fn(),
			} as unknown as ExecutionContext);
			expect(
				response.status,
				JSON.stringify(await response.clone().json()),
			).toBe(wrongTenant ? 403 : 200);
		},
	);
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

describe("modern compact built-in catalog protocol", () => {
	// A stored catalog row is ignored; the gateway lists only its built-in pair.
	const stored = {
		id: "fictional-stored-row",
		toolId: "search_native_tools",
		title: "Stored title",
		description: "Stored description",
		toolTypeId: "rpc",
		enabled: true,
		config: { transport: "catalog", endpoint: "catalog/search" },
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		annotations: { readOnlyHint: true },
	};
	const resolved = {
		app: { id: "fictional-app", slug: "fictional", name: "Fictional" },
		metadata: { mcpConfig: { codeMode: true, authMode: "authenticated" } },
		tools: [stored],
	};
	async function list(cursor?: string, scopes = "mcp:catalog.read") {
		const request = new Request("https://fictional.mcp.example.test/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"MCP-Protocol-Version": "2026-07-28",
				"Mcp-Method": "tools/list",
				"x-tedix-auth-type": "oauth",
				"x-tedix-auth-scopes": scopes,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/list",
				params: {
					...(cursor ? { cursor } : {}),
					_meta: {
						"io.modelcontextprotocol/protocolVersion": "2026-07-28",
						"io.modelcontextprotocol/clientCapabilities": {},
					},
				},
			}),
		});
		const response = await handleMcpRequest(
			request,
			resolved as never,
			createEnv(),
			{ waitUntil: vi.fn() } as unknown as ExecutionContext,
		);
		expect(response.status).toBe(cursor === "invalid-cursor" ? 400 : 200);
		return (await response.json()) as {
			result: {
				tools: { name: string; description?: string }[];
				nextCursor?: string;
			};
			error?: { code: number };
		};
	}
	it("lists the built-in pair once, after caller filtering, on the real tools/list envelope", async () => {
		const first = await list();
		const names = first.result.tools.map((tool) => tool.name);
		expect(names.filter((name) => name === "search_native_tools")).toHaveLength(
			1,
		);
		expect(names).toContain("get_native_tool_schema");
		expect(
			first.result.tools.find((tool) => tool.name === "search_native_tools"),
		).toMatchObject({ description: NATIVE_CATALOG_TOOLS[0]!.description });
		expect(first.result.nextCursor).toBeUndefined();
		expect((await list("invalid-cursor")).error?.code).toBe(-32602);
		expect(
			(await list(undefined, "mcp:work.read")).result.tools.some((tool) =>
				tool.name.endsWith("native_tools"),
			),
		).toBe(false);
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

import { McpNativeBootstrapSchema } from "@tedix/api-contract/schemas/mcp-native-transport";

describe("verified native bootstrap and opted-in Work ingress", () => {
	it("uses original OAuth context and owning native handlers with zero loader diagnostics", async () => {
		const { validateAuth } = await import("./auth-helpers");
		const factory = await import("./mcp/server-factory");
		const organizationId = "native-ingress-org";
		const descopeTenantId = "personal_local-demo-owner";
		// No stored catalog rows: the gateway builds the pair the CLI resolves Work with.
		const search = NATIVE_CATALOG_TOOLS[0]!;
		const describeRow = NATIVE_CATALOG_TOOLS[1]!;
		const work = {
			title: "List Work",
			enabled: true,
			toolTypeId: "rpc",
			outputSchema: null,
			id: "work-row",
			toolId: "list_native_work",
			config: {
				transport: "rpc",
				endpoint: "workItems/list",
				nativeDirect: true,
			},
			inputSchema: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
		};
		const app = {
			app: {
				id: "native-app",
				slug: "fictional-native",
				name: "Native fixture",
				organizationId,
				visibility: "public",
			},
			metadata: {
				mcpConfig: {
					codeMode: true,
					authMode: "authenticated",
					enforcePolicies: false,
					toolScopes: { list_native_work: ["mcp:work.read"] },
				},
			},
			tools: [work],
		};
		resolveGateway.mockResolvedValue(app);
		const context = vi.spyOn(factory, "getAppContext").mockResolvedValue({
			...app,
			capabilities: {},
			organizationId,
			expiresAt: Date.now() + 60000,
			catalogMcp: null,
			catalogResources: [],
			catalogResourceTemplates: [],
			catalogPrompts: [],
		} as unknown as CachedAppData);
		const load = vi.fn(() => {
			throw Error("load forbidden");
		});
		const get = vi.fn(() => {
			throw Error("get forbidden");
		});
		const logs = vi.spyOn(console, "log");
		const ledger = createGatewayLedgerApi();
		const api = vi.fn(async (request: Request) => {
			const path = new URL(request.url).pathname;
			if (path === "/rpc/organizations/get") {
				return Response.json({ json: { descopeTenantId } });
			}
			if (path === "/rpc/audit/appendChangeRecord") {
				const body = (await request.json()) as {
					json: Parameters<typeof ledger.appendChangeRecord>[0];
				};
				return Response.json({
					json: await ledger.appendChangeRecord(body.json),
				});
			}
			return Response.json({ json: { data: [], total: 0 } });
		});
		const workDispatches = () =>
			api.mock.calls.filter(
				([request]) => new URL(request.url).pathname === "/rpc/workItems/list",
			);
		const env = createEnv({
			ENVIRONMENT: "development",
			MCP_URL: "http://localhost:3000",
			DESCOPE_PROJECT_ID: "local-development-disabled",
			API_SERVICE: { fetch: api },
			LOADER: { load, get },
		});
		const invoke = async (
			name: string,
			arguments_: Record<string, unknown>,
			scopes = ["mcp:catalog.read", "mcp:work.read"],
			force = false,
		) => {
			vi.mocked(validateAuth).mockResolvedValueOnce({
				type: "oauth",
				userId: "local-demo-owner",
				organizationId,
				scopes,
				localDemo: true,
				payload: {
					sub: "local-demo-owner",
					dct: descopeTenantId,
					exp: 2000000000,
					iss: "fixture",
				},
			});
			const pending: Promise<unknown>[] = [];
			const response = await worker.fetch(
				new Request("http://localhost:3000/mcp?appSlug=fictional-native", {
					method: "POST",
					headers: {
						Authorization: "Bearer offline",
						Accept: "application/json, text/event-stream",
						"Content-Type": "application/json",
						"MCP-Protocol-Version": "2026-07-28",
						"Mcp-Method": "tools/call",
						"Mcp-Name": name,
						"x-tedix-auth-type": "service",
						"x-tedix-auth-org-id": "forged",
						"x-tedix-auth-scopes": "platform:admin mcp:work.admin",
						"x-tedix-native-direct": "true",
						...(force ? { "x-tedix-code-mode": "force" } : {}),
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name,
							arguments: arguments_,
							_meta: {
								"io.modelcontextprotocol/protocolVersion": "2026-07-28",
								"io.modelcontextprotocol/clientCapabilities": {},
							},
						},
					}),
				}),
				env,
				{
					waitUntil: (p: Promise<unknown>) => {
						pending.push(p);
					},
				} as ExecutionContext,
			);
			await Promise.all(pending);
			return response;
		};
		try {
			const bootstrap = await invoke("get_info", {});
			expect(bootstrap.status, await bootstrap.clone().text()).toBe(200);
			const info = (
				(await bootstrap.json()) as {
					result: {
						structuredContent: {
							nativeContext: unknown;
							nativeCatalog: unknown;
						};
					};
				}
			).result.structuredContent;
			expect(
				McpNativeBootstrapSchema.parse({
					nativeContext: info.nativeContext,
					nativeCatalog: info.nativeCatalog,
				}),
			).toMatchObject({
				nativeContext: {
					actor: { authType: "oauth" },
					organizationId,
					appId: "native-app",
				},
				nativeCatalog: {
					status: "usable",
					search: { name: search.toolId },
					describe: { name: describeRow.toolId },
				},
			});
			// The CLI searches without includeMetadata, asks for limit 100 and
			// resolves rows by `native`; the default page is only 10 rows.
			const found = await invoke(search.toolId, { query: "", limit: 100 });
			expect(found.status, await found.clone().text()).toBe(200);
			const result = (await found.json()) as {
				result: {
					structuredContent: {
						results: Array<{ callable: string; native: { name: string } }>;
					};
				};
			};
			const entry = result.result.structuredContent.results.find(
				(row) => row.native?.name === work.toolId,
			);
			expect(entry).toBeDefined();
			const described = await invoke(describeRow.toolId, {
				callable: entry!.callable,
			});
			expect(described.status, await described.clone().text()).toBe(200);
			expect(await described.json()).toMatchObject({
				result: {
					structuredContent: {
						native: {
							name: work.toolId,
							endpoint: "workItems/list",
							toolRowId: "work-row",
							eligible: true,
							authorized: true,
						},
					},
				},
			});
			const called = await invoke(work.toolId, {});
			expect(called.status, await called.clone().text()).toBe(200);
			expect(
				((await called.json()) as { result: { isError?: boolean } }).result
					.isError,
			).not.toBe(true);
			expect(api).toHaveBeenCalled();
			const before = api.mock.calls.length;
			const denied = await invoke(work.toolId, {}, ["mcp:catalog.read"]);
			expect(denied.status).toBe(403);
			expect(
				api.mock.calls
					.slice(before)
					.map(([request]) => new URL(request.url).pathname),
			).toEqual(["/rpc/audit/appendChangeRecord", "/rpc/audit/createEvent"]);
			expect((await ledger.listChangeRecords({})).at(-1)).toMatchObject({
				operation: work.toolId,
				outcome: "denied",
				decision: { gate: "edge_access", reason: "insufficient_scope" },
			});
			const forgedArguments = await invoke(work.toolId, {
				nativeDirect: true,
				organizationId: "forged",
			});
			expect(forgedArguments.status, await forgedArguments.clone().text()).toBe(
				200,
			);
			expect(
				((await forgedArguments.json()) as { result: { isError?: boolean } })
					.result.isError,
			).not.toBe(true);
			expect(workDispatches().at(-1)?.[0].headers.get("X-Tedix-Org-Id")).toBe(
				organizationId,
			);
			const forcedBootstrap = await invoke(
				"get_info",
				{},
				["mcp:catalog.read", "mcp:work.read"],
				true,
			);
			expect(await forcedBootstrap.json()).toMatchObject({
				result: {
					structuredContent: {
						nativeContext: { nativeTransportAvailable: false },
						nativeCatalog: { status: "unavailable" },
					},
				},
			});
			const forcedCall = await invoke(
				work.toolId,
				{},
				["mcp:catalog.read", "mcp:work.read"],
				true,
			);
			expect(await forcedCall.json()).toMatchObject({
				error: expect.anything(),
			});
			const priorApi = workDispatches().length;
			delete (work.config as { nativeDirect?: boolean }).nativeDirect;
			const notOpted = await invoke(work.toolId, { nativeDirect: true });
			expect(await notOpted.json()).toMatchObject({ error: expect.anything() });
			expect(workDispatches()).toHaveLength(priorApi);
			const noCatalog = await invoke("get_info", {}, ["mcp:work.read"]);
			expect(await noCatalog.json()).toMatchObject({
				result: {
					structuredContent: {
						nativeCatalog: {
							status: "unavailable",
							search: null,
							describe: null,
						},
					},
				},
			});
			expect(load).not.toHaveBeenCalled();
			expect(get).not.toHaveBeenCalled();
			expect(
				logs.mock.calls.filter((args) =>
					JSON.stringify(args).includes('"event":"loader_call"'),
				),
			).toEqual([]);
		} finally {
			context.mockRestore();
			logs.mockRestore();
		}
	});
});

// These normalized identities are the trusted post-auth ingress contract, not
// invented public AuthResult variants. Worker.fetch OAuth/Connect tests above
// separately exercise public verification and inbound-header hygiene.
describe("native bootstrap post-auth credential-family and Home ingress", () => {
	it.each([
		"oauth",
		"user",
		"m2m",
		"tedi",
		"service",
		"apiKey",
		"external_agent",
	] as const)(
		"keeps %s fast/session identity and Home catalog without loading code",
		async (authType) => {
			const factory = await import("./mcp/server-factory");
			const { buildHomeSurfaceTools } =
				await import("./mcp/home-surface-tools");
			const { buildBootstrapInfo } =
				await import("./mcp/registration/bootstrap");
			const { buildServerContext } = factory;
			const { createMcpServer } = await import("@tedix/mcp-shared/server");
			const cached = {
				app: {
					id: "family-app",
					slug: "tedix-unified",
					name: "Fictional Home",
					organizationId: "org-id",
					visibility: "public",
				},
				tools: [],
				metadata: {
					mcpConfig: {
						codeMode: true,
						enforcePolicies: false,
						authMode: "authenticated",
					},
				},
				capabilities: {},
				organizationId: "org-id",
				expiresAt: Date.now() + 60000,
				catalogMcp: null,
				catalogResources: [],
				catalogResourceTemplates: [],
				catalogPrompts: [],
			} as unknown as CachedAppData;
			const contextSpy = vi
				.spyOn(factory, "getAppContext")
				.mockResolvedValue(cached);
			const load = vi.fn(() => {
					throw Error("load forbidden");
				}),
				get = vi.fn(() => {
					throw Error("get forbidden");
				});
			const sink = vi.spyOn(console, "log");
			const env = createEnv({
				ENVIRONMENT: "development",
				LOADER: { load, get },
				API_SERVICE: {
					fetch: vi.fn(async () => Response.json({ json: { skills: [] } })),
				},
			});
			const ctx = {
				waitUntil: (p: Promise<unknown>) => {
					void p.catch(() => {});
				},
			} as ExecutionContext;
			try {
				const response = await handleMcpRequest(
					new Request("http://localhost/mcp", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"MCP-Protocol-Version": "2026-07-28",
							"Mcp-Method": "tools/call",
							"Mcp-Name": "get_info",
							"x-tedix-auth-type": authType,
							"x-tedix-auth-org-id": "org-id",
							"x-tedix-auth-user-id": "fictional-user",
							"x-tedix-auth-scopes": "mcp:catalog.read",
							"x-tedix-auth-external-principal-id": "fictional-principal",
							"x-tedix-auth-external-session-id": "fictional-session",
						},
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: 1,
							method: "tools/call",
							params: {
								name: "get_info",
								arguments: {},
								_meta: {
									"io.modelcontextprotocol/protocolVersion": "2026-07-28",
									"io.modelcontextprotocol/clientCapabilities": {},
								},
							},
						}),
					}),
					cached as unknown as Parameters<typeof handleMcpRequest>[1],
					env,
					ctx,
				);
				expect(response.status, await response.clone().text()).toBe(200);
				const info = (
					(await response.json()) as {
						result: { structuredContent: Record<string, unknown> };
					}
				).result.structuredContent;
				const actual = McpNativeBootstrapSchema.parse({
					nativeContext: info.nativeContext,
					nativeCatalog: info.nativeCatalog,
				});
				expect(actual).toMatchObject({
					nativeContext: {
						appId: "family-app",
						appSlug: "tedix-unified",
						organizationId: "org-id",
						actor: { authType },
					},
					nativeCatalog: {
						status: "usable",
						search: { name: "search_native_tools" },
						describe: { name: "get_native_tool_schema" },
					},
				});
				// Compare the actual fast-ingress payload with the shared session owner
				// using the same Home registry; registered callback transport is exercised
				// independently in server-factory.test.ts for each of these seven families.
				const homeTools = buildHomeSurfaceTools();
				expect(homeTools.some((row) => row.toolId.startsWith("home__"))).toBe(
					true,
				);
				const sessionData = {
					...cached,
					tools: [...cached.tools, ...NATIVE_CATALOG_TOOLS, ...homeTools],
				};
				const server = createMcpServer({
					name: "Fictional Home",
					version: "1.0.0",
				});
				const session = buildServerContext(
					server,
					sessionData,
					{ authType, organizationId: "org-id", scopes: ["mcp:catalog.read"] },
					env,
					ctx,
				);
				const sessionInfo = buildBootstrapInfo(session, sessionData.tools);
				expect(actual).toEqual(
					McpNativeBootstrapSchema.parse({
						nativeContext: sessionInfo.nativeContext,
						nativeCatalog: sessionInfo.nativeCatalog,
					}),
				);
				expect(load).not.toHaveBeenCalled();
				expect(get).not.toHaveBeenCalled();
				expect(
					sink.mock.calls.filter((args) =>
						JSON.stringify(args).includes('"event":"loader_call"'),
					),
				).toHaveLength(0);
			} finally {
				contextSpy.mockRestore();
				sink.mockRestore();
			}
		},
	);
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

it("returns the configured sidebar view from the actual get_info fast path", async () => {
	const factory = await import("./mcp/server-factory");
	const sidebarApp = {
		title: "Tedix",
		tabs: [
			{ id: "deck", label: "Deck", tool: "show_deck" },
			{ id: "feed", label: "Feed", tool: "show_feed" },
		],
	};
	const cached = {
		app: {
			id: "fictional-sidebar",
			slug: "fictional-sidebar",
			name: "Tedix",
			organizationId: "fictional-org",
		},
		metadata: {
			mcpConfig: { codeMode: true, authMode: "authenticated", sidebarApp },
		},
		tools: [],
		capabilities: {},
		organizationId: "fictional-org",
		catalogResources: [],
		catalogResourceTemplates: [],
		catalogPrompts: [],
	} as unknown as CachedAppData;
	const context = vi.spyOn(factory, "getAppContext").mockResolvedValue(cached);
	try {
		const response = await handleMcpRequest(
			new Request("http://localhost:3000/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"MCP-Protocol-Version": "2026-07-28",
					"Mcp-Method": "tools/call",
					"Mcp-Name": "get_info",
					"x-tedix-auth-type": "oauth",
					"x-tedix-auth-user-id": "fictional-member",
					"x-tedix-auth-org-id": "fictional-org",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "get_info",
						arguments: {},
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
				}),
			}),
			{ ...cached } as never,
			createEnv({
				API_SERVICE: {
					fetch: vi.fn(() => {
						throw new Error("API reads are not needed for bootstrap");
					}),
				},
			}),
			{ waitUntil: () => {} } as unknown as ExecutionContext,
		);
		expect(response.status, await response.clone().text()).toBe(200);
		const result = (
			(await response.json()) as { result: Record<string, unknown> }
		).result;
		expect(result._meta).toMatchObject({
			ui: {
				resourceUri:
					"ui://widgets/mcp-app/fictional-sidebar/r/sidebar-app.html",
			},
		});
		expect(result.structuredContent).toMatchObject({
			sidebarApp: {
				title: "Tedix",
				tabs: sidebarApp.tabs,
				organizations: [{ id: "fictional-org", label: "Tedix" }],
			},
		});
	} finally {
		context.mockRestore();
	}
});

it("describes the sidebar view when it is read through the organization gateway", async () => {
	// Connect advertises the view under its own slug while the request is served
	// by the organization gateway app, which carries no sidebar settings.
	const factory = await import("./mcp/server-factory");
	const cached = {
		app: {
			id: "fictional-gateway",
			slug: "fictional-gateway",
			name: "Tedix",
			organizationId: "fictional-org",
		},
		metadata: {
			mcpConfig: {
				codeMode: true,
				authMode: "authenticated",
				widgetDomain: "https://widgets.example.test",
			},
		},
		tools: [],
		capabilities: {},
		organizationId: "fictional-org",
		catalogResources: [],
		catalogResourceTemplates: [],
		catalogPrompts: [],
	} as unknown as CachedAppData;
	const context = vi.spyOn(factory, "getAppContext").mockResolvedValue(cached);
	const widgetFetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
		new Response("<!DOCTYPE html><html><body>Sidebar</body></html>", {
			headers: { "Content-Type": "text/html" },
		}),
	);
	const uri = "ui://widgets/mcp-app/fictional-connect/r/sidebar-app.html";
	try {
		const response = await handleMcpRequest(
			new Request("http://localhost:3000/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"MCP-Protocol-Version": "2026-07-28",
					Accept: "application/json, text/event-stream",
					"Mcp-Method": "resources/read",
					"Mcp-Name": uri,
					"x-tedix-auth-type": "oauth",
					"x-tedix-auth-user-id": "fictional-member",
					"x-tedix-auth-org-id": "fictional-org",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "resources/read",
					params: {
						uri,
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
				}),
			}),
			{ ...cached } as never,
			createEnv({
				MCP_UI_URL: "https://widgets.example.test",
				API_SERVICE: {
					fetch: vi.fn(async () => new Response("{}", { status: 404 })),
				},
			}),
			{ waitUntil: () => {} } as unknown as ExecutionContext,
		);
		expect(response.status, await response.clone().text()).toBe(200);
		const result = (
			(await response.json()) as {
				result: { contents: Array<{ _meta: Record<string, unknown> }> };
			}
		).result;
		expect(result.contents[0]?._meta).toMatchObject({
			"openai/widgetDomain": "https://widgets.example.test",
			"openai/widgetDescription": SIDEBAR_APP_WIDGET_DESCRIPTION,
		});
	} finally {
		widgetFetch.mockRestore();
		context.mockRestore();
	}
});

describe("stateless GET without catalog hydration", () => {
	it.each([undefined, "2025-11-25", "2026-07-28"])(
		"preserves the transport405 for protocol %s",
		async (version) => {
			const request = new Request(
				"https://fixture.mcp.test/mcp?codemode=false",
				{
					headers: version ? { "MCP-Protocol-Version": version } : {},
				},
			);
			const resolved = {
				app: { id: "fixture-get", slug: "fixture-get", name: "Fixture" },
				metadata: { mcpConfig: { codeMode: true } },
				get tools() {
					throw new Error("GET must not hydrate tools");
				},
			};
			const response = await handleMcpRequest(
				request,
				resolved as never,
				createEnv(),
				{ waitUntil: vi.fn() } as unknown as ExecutionContext,
			);
			const reference = await mountMcp(
				createMcpServer({ name: "Fixture", version: "1.0.0" }),
				request,
				{ cors: { origin: new URL(request.url).origin } },
			);
			expect(response.status).toBe(405);
			expect(await response.text()).toBe(await reference.text());
			expect([...response.headers]).toEqual([...reference.headers]);
		},
	);
});

describe("fixed-corpus evaluation native publication", () => {
	it("preserves write scope, verified organization and forced Code Mode without loading an executor", async () => {
		const factory = await import("./mcp/server-factory");
		const { EvaluateLedgerModelInputSchema } =
			await import("@tedix/api-contract/schemas/ledger-model-evaluation");
		const { zodToToolInputJsonSchema } =
			await import("@tedix/api-contract/utils/tool-json-schema");
		const native = (
			await import("@tedix/api-contract/assets/cli-native-endpoints.v1.json")
		).default;
		const tool = {
			id: "evaluation-row",
			toolId: "evaluate_ledger_model",
			title: "Evaluate ledger model",
			enabled: true,
			toolTypeId: "rpc",
			writeCapability: "write",
			annotations: { readOnlyHint: false, destructiveHint: false },
			inputSchema: zodToToolInputJsonSchema(EvaluateLedgerModelInputSchema),
			outputSchema: null,
			config: {
				transport: "rpc",
				endpoint: "workAgentSessions/evaluateLedgerModel",
				responsePath: "json",
				nativeDirect: native.nativeDirectEndpoints.includes(
					"workAgentSessions/evaluateLedgerModel",
				),
			},
		};
		const app = {
			app: {
				id: "evaluation-app",
				slug: "fictional-evaluation",
				name: "Evaluation fixture",
				organizationId: "evaluation-org",
				visibility: "public",
			},
			metadata: {
				mcpConfig: {
					codeMode: true,
					authMode: "authenticated",
					enforcePolicies: false,
					descopeResourceId: "fixture-evaluation-resource",
					toolScopes: { evaluate_ledger_model: ["mcp:work.write"] },
				},
			},
			tools: [tool],
		};
		resolveGateway.mockResolvedValue(app);
		const context = vi.spyOn(factory, "getAppContext").mockResolvedValue({
			...app,
			capabilities: {},
			organizationId: "evaluation-org",
			expiresAt: Date.now() + 60000,
			catalogMcp: null,
			catalogResources: [],
			catalogResourceTemplates: [],
			catalogPrompts: [],
		} as unknown as CachedAppData);
		const load = vi.fn(() => {
			throw new Error("Executor load forbidden");
		});
		const get = vi.fn(() => {
			throw new Error("Executor get forbidden");
		});
		// This fixture proves the MCP transport boundary. Real API router tests separately
		// enforce platform-admin, fixed inputs, egress and zero inference on denial.
		const api = vi.fn(async (_request: RequestInfo | URL) =>
			Response.json({
				json: {
					descopeTenantId: "fixture-evaluation-tenant",
					status: "completed",
					output: '{"updates":[]}',
				},
			}),
		);
		const env = createEnv({
			ENVIRONMENT: "production",
			MCP_URL: "https://mcp.tedix.dev",
			DESCOPE_PROJECT_ID: "Pfixture",
			API_SERVICE: { fetch: api },
			LOADER: { load, get },
		});
		const input = {
			surface: "status",
			caseId: "trim-tabs",
			promptVariant: "production",
			modelRef: "azure-openai/gpt-6-astra",
			evaluationId: "10000000-0000-4000-8000-000000000001",
		};
		const invoke = async (
			scopes: string[],
			organizationId = "evaluation-org",
			force = false,
		) => {
			vi.mocked(validateAuth).mockResolvedValueOnce({
				type: "oauth",
				userId: "local-demo-owner",
				organizationId,
				scopes,
				payload: {
					sub: "local-demo-owner",
					dct: "fixture-evaluation-tenant",
					exp: 2000000000,
					iss: "fixture",
				},
			});
			vi.mocked(resolveHumanMcpSelection).mockResolvedValueOnce({
				ok: true,
				selection: {
					organizations: [
						{
							organizationId,
							descopeTenantId: "fixture-evaluation-tenant",
							gatewaySlug: "fictional-evaluation",
						},
					],
				},
			});
			return worker.fetch(
				new Request("https://fictional-evaluation.mcp.tedix.dev/mcp", {
					method: "POST",
					headers: {
						Authorization: "Bearer offline",
						Accept: "application/json, text/event-stream",
						"Content-Type": "application/json",
						"MCP-Protocol-Version": "2026-07-28",
						"Mcp-Method": "tools/call",
						"Mcp-Name": tool.toolId,
						"x-tedix-auth-org-id": "forged-other-org",
						"x-tedix-auth-scopes": "platform:admin mcp:work.write",
						...(force ? { "x-tedix-code-mode": "force" } : {}),
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name: tool.toolId,
							arguments: input,
							_meta: {
								"io.modelcontextprotocol/protocolVersion": "2026-07-28",
								"io.modelcontextprotocol/clientCapabilities": {},
							},
						},
					}),
				}),
				env,
				{
					waitUntil: (promise: Promise<unknown>) => {
						void promise.catch(() => {});
					},
				} as ExecutionContext,
			);
		};
		try {
			expect(tool.config.nativeDirect).toBe(true);
			const evaluationCalls = () =>
				api.mock.calls.filter((args) =>
					new URL((args[0] as Request).url).pathname.endsWith(
						"/workAgentSessions/evaluateLedgerModel",
					),
				);
			const readOnly = await invoke(["platform:admin", "mcp:work.read"]);
			expect(readOnly.status, await readOnly.clone().text()).toBe(403);
			expect(evaluationCalls()).toHaveLength(0);
			const mismatched = await invoke(
				["platform:admin", "mcp:work.write"],
				"other-org",
			);
			expect(mismatched.status, await mismatched.clone().text()).toBe(403);
			expect(evaluationCalls()).toHaveLength(0);
			const success = await invoke(["platform:admin", "mcp:work.write"]);
			expect(success.status, await success.clone().text()).toBe(200);
			expect(await success.json()).toMatchObject({
				result: { structuredContent: { status: "completed" } },
			});
			expect(evaluationCalls()).toHaveLength(1);
			expect(
				(evaluationCalls()[0]![0] as Request).headers.get("X-Tedix-Org-Id"),
			).toBe("evaluation-org");
			const before = evaluationCalls().length;
			const forced = await invoke(
				["platform:admin", "mcp:work.write"],
				"evaluation-org",
				true,
			);
			expect(await forced.json()).toMatchObject({ error: expect.anything() });
			expect(evaluationCalls()).toHaveLength(before);
			expect(load).not.toHaveBeenCalled();
			expect(get).not.toHaveBeenCalled();
		} finally {
			context.mockRestore();
		}
	});
});
