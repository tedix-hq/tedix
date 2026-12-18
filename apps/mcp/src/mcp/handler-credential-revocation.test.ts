import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { ToolExecutionContext } from "./handler-types";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
	vi.restoreAllMocks();
});

describe("connection revocation across gateway isolates", () => {
	it.each([
		{ scope: "hybrid", tediId: undefined },
		{ scope: "tenant", tediId: "tedi-example" },
		{ scope: "user", tediId: "tedi-example" },
	] as const)(
		"observes replace, lookup failure and disconnect for $scope / $tediId without TTL expiry",
		async ({ scope, tediId }) => {
			// Separate module graphs give each simulated isolate its own warm caches.
			vi.resetModules();
			const first = new (await import("./handler")).ToolHandler();
			vi.resetModules();
			const second = new (await import("./handler")).ToolHandler();
			vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);

			for (const clientCredentials of [false, true]) {
				let storedCredential: string | null = "old-secret";
				let unavailable = false;
				const apiFetch = vi.fn(async (request: Request) => {
					expect(request.url).toContain(
						tediId && scope !== "tenant"
							? "connections/fetchTediToken"
							: "connections/fetchOrgToken",
					);
					if (unavailable) return Response.json({}, { status: 503 });
					return storedCredential
						? Response.json({ json: { accessToken: storedCredential } })
						: Response.json({}, { status: 404 });
				});
				const usedTokens: string[] = [];
				const exchange = vi.fn((authorization: string | null) => {
					const secret = atob(authorization!.slice("Basic ".length));
					return Response.json({
						access_token: `bearer-for-${secret}`,
						expires_in: 3600,
					});
				});
				globalThis.fetch = vi.fn(async (input, init) => {
					const headers = new Headers(init?.headers);
					if (String(input) === "https://auth.example.com/token")
						return exchange(headers.get("Authorization"));
					usedTokens.push(headers.get("Authorization")!);
					return Response.json({ ok: true });
				}) as typeof fetch;
				const context = {
					appId: "app-example",
					app: {
						id: "app-example",
						slug: "example",
						name: "Example",
						domain: null,
						organizationId: "org-example",
					},
					appCapabilities: {},
					env: {
						ENVIRONMENT: "test",
						API_SERVICE: { fetch: apiFetch },
					} as unknown as CloudflareEnv,
					config: {
						transport: "external",
						method: "GET",
						baseUrl: "https://api.example.com",
						endpoint: "resource",
						auth: {
							type: "connection",
							connectionId: `provider-${clientCredentials}`,
							credentialScope: scope,
							...(clientCredentials
								? {
										clientCredentials: {
											tokenUrl: "https://auth.example.com/token",
										},
									}
								: {}),
						},
					},
					toolId: "get_resource",
					requestId: "request-example",
					callerIdentity: {
						authType: "oauth",
						organizationId: "org-example",
						userId: "user-example",
						tediId,
						scopes: [],
					},
				} as ToolExecutionContext<ToolConfig>;
				const callBoth = async (status: number) => {
					for (const handler of [first, second])
						expect((await handler.execute({}, context)).status).toBe(status);
				};
				const bearer = (secret: string) =>
					`Bearer ${clientCredentials ? `bearer-for-${secret}` : secret}`;

				await callBoth(200);
				await callBoth(200);
				expect(usedTokens).toEqual(Array(4).fill(bearer("old-secret")));
				if (clientCredentials) expect(exchange).toHaveBeenCalledTimes(2);

				storedCredential = "replacement-secret";
				await callBoth(200);
				expect(usedTokens.slice(4)).toEqual(
					Array(2).fill(bearer("replacement-secret")),
				);
				if (clientCredentials) expect(exchange).toHaveBeenCalledTimes(4);

				unavailable = true;
				await callBoth(401);
				unavailable = false;
				storedCredential = null;
				await callBoth(401);
				expect(usedTokens).toHaveLength(6);
				expect(apiFetch).toHaveBeenCalledTimes(10);
				if (clientCredentials) expect(exchange).toHaveBeenCalledTimes(4);
			}
		},
	);
});

describe("hung credential lookups", () => {
	const app = {
		id: "app-example",
		slug: "example",
		name: "Example",
		domain: null,
		organizationId: "org-example",
	};
	const hungApi = {
		fetch: vi.fn(
			(request: Request) =>
				new Promise<Response>((_, reject) =>
					request.signal.addEventListener("abort", () =>
						reject(request.signal.reason),
					),
				),
		),
	};
	const base = {
		appId: app.id,
		app,
		appCapabilities: {},
		env: { ENVIRONMENT: "test", API_SERVICE: hungApi },
		toolId: "get_resource",
		requestId: "request-example",
	};

	it.each([
		{
			path: "connections/fetchPoppyToken",
			ctx: {
				verifiedPoppyAppId: app.id,
				config: {
					transport: "mcp",
					mcpServerUrl: "https://mcp.example.com/mcp",
					mcpToolName: "get_resource",
				},
			},
		},
		{
			path: "connections/fetchTediToken",
			ctx: {
				config: { transport: "external" },
				callerIdentity: {
					authType: "tedi",
					organizationId: "org-example",
					tediId: "tedi-example",
					scopes: [],
				},
			},
		},
		{
			path: "connections/fetchOrgToken",
			ctx: {
				config: { transport: "external" },
				callerIdentity: {
					authType: "oauth",
					organizationId: "org-example",
					userId: "user-example",
					scopes: [],
				},
			},
		},
	])(
		"$path gives a retryable error within its bound",
		async ({ path, ctx }) => {
			vi.useFakeTimers();
			try {
				const { fetchConnectionToken } =
					await import("./handler-connection-credentials");
				const { CREDENTIAL_LOOKUP_TIMEOUT_MS } =
					await import("./credential-errors");
				hungApi.fetch.mockClear();
				const pending = fetchConnectionToken(
					{ ...base, ...ctx } as unknown as ToolExecutionContext<ToolConfig>,
					"provider-example",
					path.endsWith("TediToken") ? "user" : "tenant",
				);
				await vi.advanceTimersByTimeAsync(CREDENTIAL_LOOKUP_TIMEOUT_MS);
				expect(String(hungApi.fetch.mock.calls[0]?.[0].url)).toContain(path);
				expect(await pending).toEqual({
					token: null,
					status: 503,
					detail: expect.stringContaining("timed out"),
					retryable: true,
				});
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("refuses the tool call as retryable, not as a missing connection", async () => {
		vi.useFakeTimers();
		try {
			const { ToolHandler } = await import("./handler");
			const { CREDENTIAL_LOOKUP_TIMEOUT_MS } =
				await import("./credential-errors");
			const pending = new ToolHandler().execute({}, {
				...base,
				config: {
					transport: "external",
					method: "GET",
					baseUrl: "https://api.example.com",
					endpoint: "resource",
					auth: {
						type: "connection",
						connectionId: "provider-example",
						credentialScope: "tenant",
					},
				},
				callerIdentity: {
					authType: "oauth",
					organizationId: "org-example",
					userId: "user-example",
					scopes: [],
				},
			} as unknown as ToolExecutionContext<ToolConfig>);
			await vi.advanceTimersByTimeAsync(CREDENTIAL_LOOKUP_TIMEOUT_MS);
			const result = await pending;
			expect(result.status).toBe(503);
			expect(result.data).toMatchObject({ retryable: true });
			expect(result.connectionRecovery).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});
});
