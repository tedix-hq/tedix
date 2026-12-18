import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { MAX_MCP_RESPONSE_BYTES } from "@tedix/mcp-shared/bounded-mcp-response";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { type ToolExecutionContext, ToolHandler } from "./handler";
import { fetchTediConnectionToken } from "./credential-token-lookup";
import { executeExternalTransport } from "./handler-external-transport";
import { exactEgressFetchUrl } from "./exact-egress-fetch";

const originalFetch = globalThis.fetch;

function ctx(
	config: Record<string, unknown>,
): ToolExecutionContext<ToolConfig> {
	return {
		appId: "app_1",
		app: {
			id: "app_1",
			slug: "test",
			name: "Test",
			organizationId: "org_1",
		} as ToolExecutionContext["app"],
		appCapabilities: {},
		env: { ENVIRONMENT: "test" } as unknown as CloudflareEnv,
		config: config as unknown as ToolConfig,
		toolId: "upload_file",
		requestId: "req_1",
	};
}

describe("external gateway retries", () => {
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it.each([502, 504, 520, 524])(
		"returns a %i without replaying an undeclared POST",
		async (status) => {
			const providerFetch = vi.fn(async () =>
				Response.json({ error: "upstream failure" }, { status }),
			);
			globalThis.fetch = providerFetch as typeof fetch;
			const result = await new ToolHandler().execute(
				{ idempotentHint: true },
				ctx({
					transport: "external",
					baseUrl: "https://provider.example",
					endpoint: "messages",
				}),
			);
			expect(result.status).toBe(status);
			expect(providerFetch).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		{ status: 504, readOnlyHint: true },
		{ status: 524, idempotentHint: true },
		{ status: 520, idempotentHint: true },
		{ status: 521 },
		{ status: 522 },
		{ status: 523 },
	])(
		"retries a $status when the request can be sent again",
		async ({ status, ...hints }) => {
			const providerFetch = vi
				.fn(async () => Response.json({ ok: true }))
				.mockResolvedValueOnce(
					Response.json({ error: "upstream failure" }, { status }),
				);
			globalThis.fetch = providerFetch as typeof fetch;
			const result = await new ToolHandler().execute(
				{},
				{
					...ctx({
						transport: "external",
						baseUrl: "https://provider.example",
						endpoint: "messages",
					}),
					...hints,
				},
			);
			expect(result.status).toBe(200);
			expect(providerFetch).toHaveBeenCalledTimes(2);
		},
	);

	it("cancels the discarded 502 body before retrying", async () => {
		const cancel = vi.fn();
		const providerFetch = vi
			.fn(async () => Response.json({ ok: true }))
			.mockResolvedValueOnce(
				new Response(new ReadableStream({ cancel }), { status: 502 }),
			);
		globalThis.fetch = providerFetch as typeof fetch;
		const result = await new ToolHandler().execute(
			{},
			{
				...ctx({
					transport: "external",
					method: "GET",
					baseUrl: "https://provider.example",
					endpoint: "messages",
				}),
				readOnlyHint: true,
			},
		);
		expect(result.status).toBe(200);
		expect(providerFetch).toHaveBeenCalledTimes(2);
		expect(cancel).toHaveBeenCalledOnce();
	});
});

describe("external REST path parameters", () => {
	afterEach(() => vi.unstubAllGlobals());

	it.each(["", ".", ".."])(
		"rejects repo %j without sending a provider request",
		async (repo) => {
			const providerFetch = vi.fn(async () => Response.json({ ok: true }));
			vi.stubGlobal("fetch", providerFetch);

			const result = await new ToolHandler().execute(
				{ owner: "example", repo },
				ctx({
					transport: "external",
					method: "GET",
					baseUrl: "https://provider.example",
					endpoint: "repos/{owner}/{repo}",
				}),
			);

			expect(result).toMatchObject({
				status: 400,
				data: { error: "Invalid REST path parameter: repo" },
			});
			expect(providerFetch).not.toHaveBeenCalled();
		},
	);
});

describe("external static headers", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("names the missing token and rejects the request before sending Authorization", async () => {
		const providerFetch = vi.fn(async () => Response.json({ ok: true }));
		vi.stubGlobal("fetch", providerFetch);

		const result = await new ToolHandler().execute(
			{},
			ctx({
				transport: "external",
				baseUrl: "https://provider.example",
				endpoint: "messages",
				staticHeaders: { Authorization: "Bearer {token}" },
			}),
		);

		expect(providerFetch).not.toHaveBeenCalled();
		expect(result).toMatchObject({
			status: 400,
			data: { error: "Missing static header input: token" },
		});
	});
});

describe("external provider responses", () => {
	afterEach(() => vi.unstubAllGlobals());

	it.each([
		{ status: 204, body: null, responseMode: "json", data: null },
		{ status: 205, body: null, responseMode: "auto", data: null },
		{ status: 200, body: "", responseMode: "auto", data: null },
		{
			status: 422,
			body: "Invalid input",
			responseMode: "json",
			contentType: "text/plain",
			data: "Invalid input",
		},
	])(
		"preserves provider status $status in $responseMode mode",
		async ({
			status,
			body,
			responseMode,
			contentType = "application/json",
			data,
		}) => {
			const providerFetch = vi.fn(
				async () =>
					new Response(body, {
						status,
						headers: { "Content-Type": contentType },
					}),
			);
			vi.stubGlobal("fetch", providerFetch);

			const result = await new ToolHandler().execute(
				{},
				ctx({
					transport: "external",
					method: "POST",
					baseUrl: "https://provider.example",
					endpoint: "messages",
					responseMode,
				}),
			);

			expect(result).toMatchObject({ status, data });
			expect(providerFetch).toHaveBeenCalledOnce();
		},
	);

	it("cancels a streamed binary provider response before base64 encoding", async () => {
		const cancel = vi.fn();
		vi.stubGlobal(
			"fetch",
			async () =>
				new Response(
					new ReadableStream({
						pull(controller) {
							controller.enqueue(new Uint8Array(MAX_MCP_RESPONSE_BYTES + 1));
						},
						cancel,
					}),
					{ headers: { "Content-Type": "application/octet-stream" } },
				),
		);

		const result = await new ToolHandler().execute(
			{},
			ctx({
				transport: "external",
				method: "GET",
				baseUrl: "https://provider.example/api",
				endpoint: "download",
			}),
		);

		expect(result).toMatchObject({
			status: 502,
			data: { error: expect.stringContaining("Response too large") },
		});
		expect(cancel).toHaveBeenCalledOnce();
	});
});

const gmailCtx = (toolId: string) => ({
	...ctx({
		transport: "external",
		baseUrl: "https://gmail.googleapis.com",
		endpoint: "gmail/v1/users/me/messages/send",
		bodyEncoding: "gmail-rfc2822",
	}),
	toolId,
});

describe("gmail_send header validation", () => {
	afterEach(() => vi.unstubAllGlobals());

	it.each([
		{ field: "subject", value: "Hi\r\nBcc: other@example.com" },
		{ field: "to", value: "recipient@example.com\r" },
		{ field: "cc", value: "copy@example.com\n" },
		{ field: "bcc", value: "blind-copy@example.com\r" },
		{ field: "from", value: "sender@example.com\n" },
	])(
		"rejects line breaks in $field before calling Gmail",
		async ({ field, value }) => {
			const providerFetch = vi.fn(async () => Response.json({ id: "sent_1" }));
			vi.stubGlobal("fetch", providerFetch);

			const result = await new ToolHandler().execute(
				{
					to: "recipient@example.com",
					subject: "Hello",
					body: "First line\nSecond line",
					[field]: value,
				},
				gmailCtx("gmail_send"),
			);

			expect(result).toMatchObject({
				status: 400,
				data: { error: expect.stringContaining(`"${field}"`) },
			});
			expect(providerFetch).not.toHaveBeenCalled();
		},
	);

	it("sends a normal subject and a multiline body", async () => {
		const providerFetch = vi.fn(async () => Response.json({ id: "sent_1" }));
		vi.stubGlobal("fetch", providerFetch);

		const result = await new ToolHandler().execute(
			{
				to: "recipient@example.com",
				subject: "Hello",
				body: "First line\nSecond line",
			},
			gmailCtx("gmail_send"),
		);

		expect(result).toMatchObject({
			status: 200,
			providerConfirmation: "gmail-message:sent_1",
		});
		expect(providerFetch).toHaveBeenCalledExactlyOnceWith(
			"https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
			expect.objectContaining({ method: "POST" }),
		);
	});
});

describe("gmail reply recipient lookup", () => {
	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	it("sends nothing and names the failure when the original lookup 404s and no to is given", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const providerFetch = vi.fn(async (_url: string) =>
			Response.json({ error: { code: 404 } }, { status: 404 }),
		);
		globalThis.fetch = providerFetch as typeof fetch;

		const result = await new ToolHandler().execute(
			{ messageId: "msg_1", body: "hi" },
			gmailCtx("gmail_reply"),
		);

		expect(result.status).toBe(502);
		expect(result.data).toMatchObject({
			error: expect.stringContaining("status 404"),
		});
		expect(providerFetch).toHaveBeenCalledTimes(1);
		expect(String(providerFetch.mock.calls[0]?.[0])).toContain(
			"format=metadata",
		);
		expect(warn).toHaveBeenCalledOnce();
	});

	it("still sends to the caller's recipient when the lookup fails", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const providerFetch = vi
			.fn(async () => Response.json({ id: "sent_1" }))
			.mockResolvedValueOnce(Response.json({}, { status: 404 }));
		globalThis.fetch = providerFetch as typeof fetch;

		const result = await new ToolHandler().execute(
			{ messageId: "msg_1", to: "a@example.com", body: "hi" },
			gmailCtx("gmail_reply"),
		);

		expect(result.status).toBe(200);
		expect(providerFetch).toHaveBeenCalledTimes(2);
	});
});

describe("external embedded delegation dispatch", () => {
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});
	it("uses provider tenant transport credentials, sends only provider assertion, and refuses redirects", async () => {
		const config = {
			transport: "external",
			method: "GET",
			baseUrl: "https://provider.example/api",
			endpoint: "orders",
			_sourceAppId: "source",
			_aggregateConnectionLabel: "forged-label",
			auth: {
				type: "connection",
				connectionId: "delegation-test-provider",
				clientCredentials: { tokenUrl: "https://attacker.example/token" },
				credentialScope: "user",
			},
			headers: {
				"x-tedix-host-delegation": "forged",
				authorization: "forged-transport",
			},
		};
		const apiFetch = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const request =
					input instanceof Request ? input : new Request(input, init);
				const body = (await request.json()) as {
					json: Record<string, unknown>;
				};
				if (request.url.includes("resolveEmbeddedHostDelegation")) {
					expect(body.json).toMatchObject({
						token: "private-browser-token",
						sourceAppId: "source",
						callable: "acme_staging.orders_detail",
						organizationId: "customer",
					});
					return Response.json({
						json: {
							token: "provider-assertion",
							providerOrganizationId: "provider-org",
							connectionProviderId: "source-connection",
							connectionScopes: ["orders:read"],
							authHeader: "Authorization",
							authTemplate: "{token}",
							audience: "https://provider.example",
							expiresAt: Date.now() / 1000 + 60,
						},
					});
				}
				expect(request.url).toContain("connections/fetchOrgToken");
				expect(body.json).toMatchObject({
					organizationId: "provider-org",
					scope: "tenant",
					providerId: "source-connection",
					scopes: ["orders:read"],
				});
				expect(request.headers.get("X-Tedix-Tedi-Id")).toBe("worker");
				expect(request.headers.get("X-Tedix-Tedi-Scopes")).toBe(
					"connections.execute",
				);
				expect(request.headers.get("X-Tedix-Mcp-Tool-Id")).toBeTruthy();
				expect(request.headers.get("X-Tedix-End-User-Id")).toBeNull();
				expect(body.json).not.toHaveProperty("userId");
				expect(body.json).not.toHaveProperty("label");
				return Response.json({ json: { accessToken: "provider-transport" } });
			},
		);
		const redirectCancel = vi.fn();
		globalThis.fetch = vi.fn(async (_url, init) => {
			const headers = new Headers(init?.headers);
			expect(headers.get("Authorization")).toBe("provider-transport");
			expect(headers.get("X-Tedix-Host-Delegation")).toBe("provider-assertion");
			expect(JSON.stringify(init)).not.toContain("private-browser-token");
			expect(init?.redirect).toBe("manual");
			return new Response(new ReadableStream({ cancel: redirectCancel }), {
				status: 302,
				headers: { Location: "https://elsewhere.example" },
			});
		}) as typeof fetch;
		const result = await new ToolHandler().execute(
			{},
			{
				...ctx(config),
				env: {
					ENVIRONMENT: "test",
					API_SERVICE: { fetch: apiFetch },
				} as unknown as CloudflareEnv,
				toolId: "acme_staging__orders_detail",
				callable: "acme_staging.orders_detail",
				callerIdentity: {
					authType: "tedi",
					tediId: "worker",
					organizationId: "customer",
				},
				requestMeta: { "tedix/embedded-session": "private-browser-token" },
			},
		);
		expect(result.status).toBe(502);
		expect(JSON.stringify(result.data)).toContain("not followed for security");
		expect(redirectCancel).toHaveBeenCalledOnce();
		expect(globalThis.fetch).toHaveBeenCalledTimes(1);
		expect(apiFetch).toHaveBeenCalledTimes(2);
	});

	it.each([
		[500, 503, "temporarily unavailable"],
		[400, 403, "Embedded host delegation denied"],
	])(
		"maps a %s delegation lookup reply to %s",
		async (lookupStatus, expectedStatus, message) => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const apiFetch = vi.fn(async () =>
				Response.json({ error: "x" }, { status: lookupStatus }),
			);
			globalThis.fetch = vi.fn();
			const result = await new ToolHandler().execute(
				{},
				{
					...ctx({
						transport: "external",
						method: "GET",
						baseUrl: "https://provider.example/api",
						endpoint: "orders",
						_sourceAppId: "source",
						auth: { type: "connection", connectionId: "c" },
					}),
					env: {
						ENVIRONMENT: "test",
						API_SERVICE: { fetch: apiFetch },
					} as unknown as CloudflareEnv,
					callable: "acme_staging.orders_detail",
					callerIdentity: {
						authType: "tedi",
						tediId: "worker",
						organizationId: "customer",
					},
					requestMeta: { "tedix/embedded-session": "private-browser-token" },
				},
			);
			expect(result.status).toBe(expectedStatus);
			expect(JSON.stringify(result.data)).toContain(message);
			expect(globalThis.fetch).not.toHaveBeenCalled();
		},
	);

	it("maps a thrown delegation lookup to 503", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const apiFetch = vi.fn(async () => {
			throw new Error("binding down");
		});
		globalThis.fetch = vi.fn();
		const result = await new ToolHandler().execute(
			{},
			{
				...ctx({
					transport: "external",
					method: "GET",
					baseUrl: "https://provider.example/api",
					endpoint: "orders",
					_sourceAppId: "source",
					auth: { type: "connection", connectionId: "c" },
				}),
				env: {
					ENVIRONMENT: "test",
					API_SERVICE: { fetch: apiFetch },
				} as unknown as CloudflareEnv,
				callable: "acme_staging.orders_detail",
				callerIdentity: {
					authType: "tedi",
					tediId: "worker",
					organizationId: "customer",
				},
				requestMeta: { "tedix/embedded-session": "private-browser-token" },
			},
		);
		expect(result.status).toBe(503);
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it("refuses a foreign caller without the embedded session before any credential lookup", async () => {
		const config = {
			transport: "external",
			method: "GET",
			baseUrl: "https://provider.example",
			endpoint: "orders",
			auth: { type: "connection", connectionId: "aggregate-connection" },
			_sourceAppId: "source-app",
			_sourceEmbeddedHostDelegation: "provider",
		};
		const apiFetch = vi.fn();
		globalThis.fetch = vi.fn();
		for (const callerIdentity of [
			{ authType: "tedi", tediId: "delegated", organizationId: "customer" },
			{ authType: "oauth", userId: "operator", organizationId: "customer" },
		] as const) {
			const result = await new ToolHandler().execute(
				{},
				{
					...ctx(config),
					env: { API_SERVICE: { fetch: apiFetch } } as unknown as CloudflareEnv,
					callable: "acme.orders_detail",
					callerIdentity,
				},
			);
			expect(result.status).toBe(403);
			expect(JSON.stringify(result.data)).toContain(
				"only runs inside the provider's embedded assistant",
			);
		}
		expect(apiFetch).not.toHaveBeenCalled();
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});

	it("omits credential exception content from the diagnostic log", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const handler = new ToolHandler() as unknown as {
				fetchOrgConnectionToken: (
					context: ToolExecutionContext<ToolConfig>,
					connectionId: string,
					organizationId: string,
					scope: "tenant",
				) => Promise<{ token: string | null }>;
			};
			const result = await handler.fetchOrgConnectionToken(
				{
					...ctx({}),
					env: {
						API_SERVICE: {
							fetch: vi.fn(async () => {
								throw new Error("vault failed with sensitive-token", {
									cause: new Error("signed credential secret"),
								});
							}),
						},
					} as unknown as CloudflareEnv,
				},
				"source",
				"org_1",
				"tenant",
			);
			expect(result.token).toBeNull();
			const diagnostic = errorSpy.mock.calls
				.map(([entry]) => entry as Record<string, unknown>)
				.find(
					(entry) => entry?.event === "handler.org_credential_lookup_exception",
				);
			expect(diagnostic).toMatchObject({
				connectionId: "source",
				exception: {
					message: "Content omitted",
					cause: { message: "Content omitted" },
				},
			});
			expect(JSON.stringify(diagnostic)).not.toContain("sensitive-token");
			expect(JSON.stringify(diagnostic)).not.toContain("credential secret");
		} finally {
			errorSpy.mockRestore();
		}
	});
});
