import { inspect } from "node:util";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { MAX_MCP_RESPONSE_BYTES } from "@tedix/mcp-shared/bounded-mcp-response";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import getDraft from "../../tool-definitions/gmail/get_draft.json";
import { executeExternalTransport } from "./handler-external-transport";
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";
import { fetchOrgConnectionToken } from "./credential-token-lookup";

const { noteAccountAnswer } = vi.hoisted(() => ({
	noteAccountAnswer: vi.fn(),
}));
vi.mock("@tedix/db/queries/refused-accounts", () => ({ noteAccountAnswer }));
vi.mock("@tedix/db/core-store/scope", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/scope")>()),
	coreDb: () => "db",
}));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function ctx(
	config: Record<string, unknown> = {},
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
		config: {
			transport: "external",
			baseUrl: "https://provider.example",
			endpoint: "messages",
			...config,
		} as ToolConfig,
		toolId: "upload_file",
		requestId: "req_1",
	};
}

describe("external gateway retries", () => {
	it("sends a consented skill write once and stops on account replacement or consent withdrawal", async () => {
		const provider = vi.fn(async () => Response.json({ ok: true }));
		vi.stubGlobal("fetch", provider);
		const context = ctx({
			method: "POST",
			auth: { type: "connection", connectionId: "provider", scope: "tenant" },
		});
		const account = {
			organizationId: "org_1",
			providerId: "provider",
			scope: "tenant" as const,
			accountRevisionDigest: "a".repeat(64),
		};
		const revalidateSkillConsent = vi.fn(async () => true);
		context.expectedPolicyCredential = { ...account, revalidateSkillConsent };
		const send = (selectedCredential = account) =>
			executeExternalTransport({}, context, context.config, "messages", {
				fetchConnectionToken: async () => ({
					token: "example",
					selectedCredential,
				}),
				fetchOrgConnectionToken: vi.fn(),
			});
		expect(
			(await send({ ...account, accountRevisionDigest: "b".repeat(64) }))
				.status,
		).toBe(403);
		revalidateSkillConsent.mockResolvedValueOnce(false);
		expect((await send()).status).toBe(403);
		expect(provider).not.toHaveBeenCalled();
		expect((await send()).status).toBe(200);
		expect(provider).toHaveBeenCalledOnce();
	});
	it("does not let a caller mark an undeclared POST safe to replay", async () => {
		const providerFetch = vi.fn(async () =>
			Response.json({ error: "upstream timeout" }, { status: 524 }),
		);
		vi.stubGlobal("fetch", providerFetch);

		const result = await new ToolHandler().execute(
			{ idempotentHint: true },
			ctx(),
		);

		expect(result.status).toBe(524);
		expect(providerFetch).toHaveBeenCalledOnce();
	});

	it.each([
		{ status: 502, hints: { readOnlyHint: true } },
		{ status: 524, hints: { idempotentHint: true } },
		{ status: 522, hints: {} },
	])(
		"cancels the $status response and retries when replay is safe",
		async ({ status, hints }) => {
			const cancel = vi.fn();
			const providerFetch = vi
				.fn(async () => {
					expect(cancel).toHaveBeenCalledOnce();
					return Response.json({ ok: true });
				})
				.mockResolvedValueOnce(
					new Response(new ReadableStream({ cancel }), { status }),
				);
			vi.stubGlobal("fetch", providerFetch);
			const result = await new ToolHandler().execute(
				{},
				{ ...ctx(), ...hints },
			);
			expect(result.status).toBe(200);
			expect(providerFetch).toHaveBeenCalledTimes(2);
		},
	);
});

describe("external REST path parameters", () => {
	it("authorizes a Tasks read against the same list and task used in its path", async () => {
		const context = ctx({
			auth: {
				type: "connection",
				connectionId: "google-tasks",
				scope: "tenant",
			},
			method: "GET",
			baseUrl: "https://tasks.googleapis.com",
			endpoint: "tasks/v1/lists/:tasklist/tasks/:task",
		});
		const fetchConnectionToken = vi.fn(async () => ({ token: "test-token" }));
		const provider = vi.fn(async () => Response.json({ id: "task_1" }));
		vi.stubGlobal("fetch", provider);
		const args = { tasklist: "List_A", task: "task_1" };
		const result = await executeExternalTransport(
			args,
			context,
			context.config,
			context.config.endpoint,
			{ fetchConnectionToken, fetchOrgConnectionToken: vi.fn() },
		);
		expect(result.status).toBe(200);
		expect(fetchConnectionToken).toHaveBeenCalledWith(
			context,
			"google-tasks",
			"tenant",
			undefined,
			undefined,
			args,
		);
		expect(provider).toHaveBeenCalledWith(
			"https://tasks.googleapis.com/tasks/v1/lists/List_A/tasks/task_1",
			expect.objectContaining({ method: "GET" }),
		);
	});
	it.each(["", ".", ".."])(
		"rejects repo %j without sending a provider request",
		async (repo) => {
			const providerFetch = vi.fn();
			vi.stubGlobal("fetch", providerFetch);

			const result = await new ToolHandler().execute(
				{ owner: "example", repo },
				ctx({
					method: "GET",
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

describe("external address", () => {
	it.each([
		["https://provider.example", "/writes", "https://provider.example/writes"],
		["https://provider.example/", "writes", "https://provider.example/writes"],
		[
			"https://provider.example/v1/",
			"/writes/{id}",
			"https://provider.example/v1/writes/a%2Fb",
		],
		[
			"https://provider.example/graphql/",
			"",
			"https://provider.example/graphql/",
		],
	])("joins %s and %j with one slash", async (baseUrl, endpoint, address) => {
		const providerFetch = vi.fn(async (_url: string) =>
			Response.json({ ok: true }),
		);
		vi.stubGlobal("fetch", providerFetch);
		for (const method of ["GET", "POST"] as const)
			await new ToolHandler().execute(
				{ id: "a/b" },
				ctx({ method, baseUrl, endpoint, runtimeOnlyParams: [] }),
			);
		expect(
			providerFetch.mock.calls.map(([url]) => String(url).split("?")[0]),
		).toEqual([address, address]);
	});
});

describe("external static headers", () => {
	it("names the missing token and rejects the request before sending Authorization", async () => {
		const providerFetch = vi.fn();
		vi.stubGlobal("fetch", providerFetch);

		const result = await new ToolHandler().execute(
			{},
			ctx({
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

describe("an account the provider answers for", () => {
	const account = {
		organizationId: "org_1",
		providerId: "provider",
		scope: "tenant",
	} as const;
	const call = async (status: number, bodyEncoding?: string) => {
		noteAccountAnswer.mockReset();
		vi.stubGlobal("fetch", async () =>
			Response.json({ message: "bad token" }, { status }),
		);
		const context = ctx({
			auth: { type: "connection", connectionId: "provider", scope: "tenant" },
			...(bodyEncoding && { bodyEncoding }),
		});
		return executeExternalTransport(
			{ id: "draft", to: "pat@example.com" },
			context,
			context.config,
			"messages",
			{
				fetchConnectionToken: async () => ({
					token: "test-token",
					selectedCredential: account,
				}),
				fetchOrgConnectionToken: vi.fn(),
			},
		);
	};

	it.each([undefined, "gmail-rfc2822", "gmail-draft-send"])(
		"marks it after a 401 and names the step that fixes it (%s)",
		async (bodyEncoding) => {
			const result = await call(401, bodyEncoding);
			expect(noteAccountAnswer.mock.calls).toEqual([["db", account, false]]);
			expect(result).toMatchObject({
				status: 401,
				data: {
					error: expect.stringContaining("/admin/connections?connect=provider"),
					capability: { state: "needs_reauth" },
					providerResponse: { message: "bad token" },
				},
			});
		},
	);

	it.each([400, 403, 408, 429, 500])(
		"does not mark it after a %i",
		async (status) => {
			await call(status);
			expect(noteAccountAnswer).not.toHaveBeenCalled();
		},
	);

	it("clears it after a call that worked", async () => {
		await call(200);
		expect(noteAccountAnswer.mock.calls).toEqual([["db", account, true]]);
	});
});

describe("external provider responses", () => {
	it.each([
		{ status: 204, body: null, responseMode: "json", data: null },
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
			vi.stubGlobal(
				"fetch",
				async () =>
					new Response(body, {
						status,
						headers: { "Content-Type": contentType },
					}),
			);

			const result = await new ToolHandler().execute({}, ctx({ responseMode }));

			expect(result).toMatchObject({ status, data });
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

it("reads the create_draft ID once in the selected mailbox and returns its labels", async () => {
	const created = { id: "r-123", threadId: "thread-1", messageId: "message-1" };
	const account = "00000000-0000-4000-8000-000000000001";
	const context = {
		...ctx(getDraft.config),
		toolId: getDraft.toolId,
		requestedConnectionInstanceId: account,
	};
	const providerFetch = vi.fn(async () =>
		Response.json({ id: created.id, message: { labelIds: ["DRAFT"] } }),
	);
	vi.stubGlobal("fetch", providerFetch);
	const result = await executeExternalTransport(
		{ draftId: created.id },
		context,
		context.config,
		context.config.endpoint,
		{
			fetchConnectionToken: async (ctx, providerId, scope, scopes) => {
				expect([
					providerId,
					scope,
					scopes,
					ctx.requestedConnectionInstanceId,
				]).toEqual(["google-gmail", "user", undefined, account]);
				return {
					token: "test-token",
					selectedCredential: {
						organizationId: "org_1",
						providerId,
						scope: "user",
						userId: "user_1",
						connectionInstanceId: account,
					},
				};
			},
			fetchOrgConnectionToken: vi.fn(),
		},
	);
	expect(providerFetch).toHaveBeenCalledExactlyOnceWith(
		"https://gmail.googleapis.com/gmail/v1/users/me/drafts/r-123?fields=id%2Cmessage%28labelIds%29",
		expect.objectContaining({
			method: "GET",
			headers: expect.objectContaining({ Authorization: "Bearer test-token" }),
		}),
	);
	expect(result).toMatchObject({
		status: 200,
		data: { id: created.id, message: { labelIds: ["DRAFT"] } },
		credentialReceipt: { connectionInstanceId: account },
	});
});

const gmailCtx = (toolId: string) => ({
	...ctx({
		baseUrl: "https://gmail.googleapis.com",
		endpoint: "gmail/v1/users/me/messages/send",
		bodyEncoding: "gmail-rfc2822",
	}),
	toolId,
});

describe("gmail_send header validation", () => {
	it("uses the selected Gmail identity and refuses a subsequently revoked alias", async () => {
		const providerFetch = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({
					sendAs: [
						{
							sendAsEmail: "team@example.org",
							verificationStatus: "accepted",
							replyToAddress: "reply@example.org",
						},
					],
				}),
			)
			.mockResolvedValueOnce(Response.json({ id: "sent_1" }))
			.mockResolvedValueOnce(
				Response.json({
					sendAs: [
						{ sendAsEmail: "team@example.org", verificationStatus: "pending" },
					],
				}),
			);
		vi.stubGlobal("fetch", providerFetch);
		const send = () =>
			new ToolHandler().execute(
				{ from: "TEAM@example.org", to: "recipient@example.org", body: "Hi" },
				gmailCtx("gmail_send"),
			);
		expect((await send()).status).toBe(200);
		expect(
			Buffer.from(
				JSON.parse(providerFetch.mock.calls[1]![1].body).raw,
				"base64url",
			).toString(),
		).toContain("From: team@example.org\r\nReply-To: reply@example.org");
		expect((await send()).status).toBe(400);
		expect(providerFetch).toHaveBeenCalledTimes(3);
	});
	it("checks a saved draft’s current sender before delivery", async () => {
		const providerFetch = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({
					message: {
						payload: {
							headers: [{ name: "From", value: "Team <team@example.org>" }],
						},
					},
				}),
			)
			.mockResolvedValueOnce(
				Response.json({
					sendAs: [{ sendAsEmail: "owner@example.org", isPrimary: true }],
				}),
			);
		vi.stubGlobal("fetch", providerFetch);
		const result = await new ToolHandler().execute(
			{ id: "saved_1" },
			ctx({
				baseUrl: "https://gmail.googleapis.com",
				endpoint: "gmail/v1/users/me/drafts/send",
				bodyEncoding: "gmail-draft-send",
			}),
		);
		expect(result.status).toBe(400);
		expect(providerFetch).toHaveBeenCalledTimes(2);
	});
	it.each([
		{ field: "subject", value: "Hi\r\nBcc: other@example.com" },
		{ field: "to", value: "recipient@example.com\r" },
		{ field: "cc", value: "copy@example.com\n" },
		{ field: "bcc", value: "blind-copy@example.com\r" },
		{ field: "from", value: "sender@example.com\n" },
	])(
		"rejects line breaks in $field before calling Gmail",
		async ({ field, value }) => {
			const providerFetch = vi.fn();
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
	it("sends nothing and names the failure when the original lookup 404s and no to is given", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const providerFetch = vi.fn(async () =>
			Response.json({ error: { code: 404 } }, { status: 404 }),
		);
		vi.stubGlobal("fetch", providerFetch);

		const result = await new ToolHandler().execute(
			{ messageId: "msg_1", body: "hi" },
			gmailCtx("gmail_reply"),
		);

		expect(result.status).toBe(502);
		expect(result.data).toMatchObject({
			error: expect.stringContaining("status 404"),
		});
		expect(providerFetch).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("/messages/msg_1?format=metadata"),
			expect.anything(),
		);
	});

	it("still sends to the caller's recipient when the lookup fails", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const providerFetch = vi
			.fn(async () => Response.json({ id: "sent_1" }))
			.mockResolvedValueOnce(Response.json({}, { status: 404 }));
		vi.stubGlobal("fetch", providerFetch);

		const result = await new ToolHandler().execute(
			{ messageId: "msg_1", to: "a@example.com", body: "hi" },
			gmailCtx("gmail_reply"),
		);

		expect(result.status).toBe(200);
		expect(providerFetch).toHaveBeenCalledTimes(2);
	});
});

describe("external embedded delegation dispatch", () => {
	function delegatedCtx(apiFetch: typeof fetch, config = {}, embedded = true) {
		return {
			...ctx({
				method: "GET",
				endpoint: "orders",
				_sourceAppId: "source",
				auth: { type: "connection", connectionId: "aggregate-connection" },
				...config,
			}),
			env: {
				ENVIRONMENT: "test",
				API_SERVICE: { fetch: apiFetch },
			} as unknown as CloudflareEnv,
			toolId: "acme_staging__orders_detail",
			callable: "acme_staging.orders_detail",
			callerIdentity: {
				authType: "tedi" as const,
				tediId: "worker",
				organizationId: "customer",
			},
			requestMeta: embedded
				? { "tedix/embedded-session": "private-browser-token" }
				: {},
		};
	}

	it("uses provider tenant credentials on the provider route and refuses redirects", async () => {
		const config = {
			baseUrl: "https://provider.example/api",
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
				expect(request.headers.get("X-Tedix-End-User-Id")).toBeNull();
				expect(body.json).not.toHaveProperty("userId");
				expect(body.json).not.toHaveProperty("label");
				return Response.json({ json: { accessToken: "provider-transport" } });
			},
		);
		const redirectCancel = vi.fn();
		const providerFetch = vi.fn(
			async (_url: string, _init: RequestInit) =>
				new Response(new ReadableStream({ cancel: redirectCancel }), {
					status: 302,
					headers: { Location: "https://elsewhere.example" },
				}),
		);
		vi.stubGlobal("fetch", providerFetch);
		const result = await new ToolHandler().execute(
			{},
			delegatedCtx(apiFetch, config),
		);
		expect(result).toMatchObject({
			status: 502,
			data: { error: expect.stringContaining("not followed for security") },
		});
		expect(providerFetch).toHaveBeenCalledExactlyOnceWith(
			"https://provider.example/api/orders",
			expect.objectContaining({ method: "GET", redirect: "manual" }),
		);
		const [, init] = providerFetch.mock.calls[0]!;
		const headers = new Headers(init.headers);
		expect(headers.get("Authorization")).toBe("provider-transport");
		expect(headers.get("X-Tedix-Host-Delegation")).toBe("provider-assertion");
		expect(JSON.stringify(providerFetch.mock.calls)).not.toContain(
			"private-browser-token",
		);
		expect(redirectCancel).toHaveBeenCalledOnce();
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
			const providerFetch = vi.fn();
			vi.stubGlobal("fetch", providerFetch);
			const result = await new ToolHandler().execute(
				{},
				delegatedCtx(apiFetch),
			);
			expect(result).toMatchObject({
				status: expectedStatus,
				data: { error: expect.stringContaining(message) },
			});
			expect(providerFetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ authType: "tedi", tediId: "delegated", organizationId: "customer" },
		{ authType: "oauth", userId: "operator", organizationId: "customer" },
	] as const)(
		"refuses a foreign $authType caller without an embedded session",
		async (callerIdentity) => {
			const apiFetch = vi.fn();
			const providerFetch = vi.fn();
			vi.stubGlobal("fetch", providerFetch);
			const result = await new ToolHandler().execute(
				{},
				{
					...delegatedCtx(
						apiFetch,
						{ _sourceEmbeddedHostDelegation: "provider" },
						false,
					),
					callerIdentity,
				},
			);
			expect(result).toMatchObject({
				status: 403,
				data: {
					error: expect.stringContaining(
						"only runs inside the provider's embedded assistant",
					),
				},
			});
			expect(apiFetch).not.toHaveBeenCalled();
			expect(providerFetch).not.toHaveBeenCalled();
		},
	);
});

it("omits credential exception content from the diagnostic log", async () => {
	const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	const apiFetch = vi.fn().mockRejectedValue(
		new Error("sensitive-token", {
			cause: new Error("signed credential secret"),
		}),
	);
	await fetchOrgConnectionToken(
		{
			...ctx(),
			env: { API_SERVICE: { fetch: apiFetch } } as unknown as CloudflareEnv,
		},
		"source",
		"org_1",
		"tenant",
	);
	expect(errorSpy).toHaveBeenCalledWith(
		expect.objectContaining({
			event: "handler.org_credential_lookup_exception",
			connectionId: "source",
		}),
	);
	const logged = inspect(errorSpy.mock.calls, { depth: null });
	expect(logged).not.toContain("sensitive-token");
	expect(logged).not.toContain("credential secret");
});
