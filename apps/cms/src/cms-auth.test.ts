import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { exchangeToken } from "@tedix/auth/token-exchange";
import { getCmsTemplateSelection } from "./agent/storage";
vi.mock("@cloudflare/sandbox", () => ({ DirectoryBackupGateway: class {} }));
vi.mock("@tedix/container-runtime/sandbox", () => ({
	NativeContainerSandbox: class {},
}));

vi.mock("./agent/storage", () => ({ getCmsTemplateSelection: vi.fn() }));
vi.mock("cloudflare:workers", () => ({
	DurableObject: class {},
	WorkerEntrypoint: class {},
	WorkflowEntrypoint: class {},
}));
vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class extends Error {},
}));
vi.mock("./agent/deploy-workflow", () => ({
	DeployWorkflow: class {},
	deployStatusKey: vi.fn(),
}));
vi.mock("./agent/image-generation-workflow", () => ({
	ImageGenerationWorkflow: class {},
	imageGenerationStatusKey: vi.fn(),
}));
vi.mock("./container/site-builder-sandbox", () => ({
	SiteBuilderSandboxRuntime: class {},
}));
vi.mock("./sandbox", () => ({ getSiteBuilderSandbox: vi.fn() }));

const bundles = vi.hoisted(() => ({ listTenantBundleVersions: vi.fn() }));
vi.mock("@tedix/provisioning/cms", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/provisioning/cms")>()),
	...bundles,
}));

const jwt = vi.hoisted(() => ({ validateToken: vi.fn() }));
vi.mock("@tedix/auth/jwt", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/jwt")>()),
	...jwt,
}));

import app, { authenticateRequest } from "./index";

const env = { PLATFORM_SERVICE_TOKEN: "service-secret" } as never;
const tediHeaders = {
	"X-Tedix-Tedi-Id": "cto-1",
	"X-Tedix-Tedi-Scopes": "mcp:content.admin platform:admin",
	"X-Tedix-Actor-Type": "tedi",
	"X-Tedix-Actor-Id": "cto-1",
	"X-Tedix-Connection-Label": "tedix",
};
function request(headers: Record<string, string>) {
	return new Request("https://builder.tedix.dev/mcp", { headers });
}

describe("CMS tedi platform delegation", () => {
	beforeEach(() => {
		jwt.validateToken.mockReset();
		jwt.validateToken.mockRejectedValue(new Error("Invalid token"));
	});

	it("accepts matching tedi profile authority only with the service credential", async () => {
		expect(
			await authenticateRequest(
				request({
					...tediHeaders,
					Authorization: "Bearer service-secret",
				}),
				env,
			),
		).toMatchObject({
			authenticated: true,
			authType: "service-token",
			platformAdmin: true,
			orgSlug: "tedix",
		});
		expect(jwt.validateToken).not.toHaveBeenCalled();
	});

	it.each([
		{ "X-Tedix-Tedi-Scopes": "mcp:content.admin" },
		{ "X-Tedix-Tedi-Id": "" },
		{ "X-Tedix-Actor-Id": "other-tedi" },
		{ "X-Tedix-Actor-Type": "service" },
		{ "X-Tedix-Actor-Type": "kernel" },
		{ "X-Tedix-Tedi-Scopes": "" },
	])(
		"denies platform authority for incomplete or ordinary delegation %j",
		async (override) => {
			expect(
				await authenticateRequest(
					request({
						...tediHeaders,
						...override,
						Authorization: "Bearer service-secret",
					}),
					env,
				),
			).toMatchObject({
				authenticated: true,
				platformAdmin: false,
				orgSlug: "tedix",
			});
		},
	);

	it.each([undefined, "Bearer wrong-secret"])(
		"ignores spoofed delegation without the service credential %s",
		async (authorization) => {
			const headers: Record<string, string> = { ...tediHeaders };
			if (authorization) headers.Authorization = authorization;
			expect(await authenticateRequest(request(headers), env)).toMatchObject({
				authenticated: false,
			});
		},
	);

	it("does not elevate a valid ordinary user token using tedi headers", async () => {
		jwt.validateToken.mockResolvedValue({ sub: "human-1" });
		const headers = { ...tediHeaders, Authorization: "Bearer human-token" };
		delete (headers as Partial<typeof headers>)["X-Tedix-Connection-Label"];
		expect(await authenticateRequest(request(headers), env)).toMatchObject({
			authenticated: true,
			authType: "user",
			platformAdmin: false,
		});
	});

	it("preserves explicitly granted forwarded human platform authority", async () => {
		jwt.validateToken.mockResolvedValue({
			sub: "human-1",
			scope: "platform:admin",
		});
		expect(
			await authenticateRequest(
				request({
					Authorization: "Bearer service-secret",
					"X-Forwarded-Authorization": "Bearer aaa.bbb.ccc",
				}),
				env,
			),
		).toMatchObject({ authenticated: true, platformAdmin: true });
	});
});

describe("CMS external-agent content reads", () => {
	const organizationId = "bbbbbbbb-0000-4000-8000-000000000001";
	const principalId = "bbbbbbbb-0000-4000-8000-000000000002";
	const sessionId = "bbbbbbbb-0000-4000-8000-000000000003";
	const audience = "https://example.test/mcp";
	const readScope = "mcp:content.read";
	const dispatch = vi.fn(async (_request: Request) =>
		Response.json({ success: true, data: { id: "home" } }),
	);
	const apiFetch = vi.fn<(request: Request) => Promise<Response>>();
	const cmsEnv = {
		DB: {},
		API_SERVICE: { fetch: apiFetch },
		CMS_DISPATCH: { fetch: dispatch },
		PLATFORM_SERVICE_TOKEN: "service-secret",
		CMS_INTERNAL_AUTH_TOKEN: "cms-internal-secret",
	} as never;

	beforeEach(() => {
		dispatch.mockClear();
		jwt.validateToken.mockReset().mockRejectedValue(new Error("Invalid token"));
		vi.mocked(getCmsTemplateSelection).mockImplementation(
			async (_db, slug) => ({
				organizationId:
					slug === "landing"
						? organizationId
						: "bbbbbbbb-0000-4000-8000-000000000004",
				blogTemplateSlug: null,
				metaTemplateSlug: null,
			}),
		);
		apiFetch.mockReset().mockImplementation(async (request) =>
			new URL(request.url).pathname.endsWith("/createEvent")
				? Response.json({ json: { success: true } })
				: Response.json({
						json: {
							principal: { id: principalId, organizationId, metadata: {} },
							session: { id: sessionId },
							credentialScopes: [readScope],
						},
					}),
		);
	});

	async function issue(secret = "service-secret", scope = readScope) {
		return exchangeToken({
			subject: {
				sub: `external-agent-session:${sessionId}`,
				organizationId,
				scopes: [scope],
				expiresAt: Math.floor(Date.now() / 1000) + 60,
			},
			actor: `external-agent:${principalId}`,
			audience,
			allowedAudiences: [audience],
			requestedScopes: [scope],
			consentedScopes: [scope],
			actorEntitlement: [scope],
			secret,
		});
	}

	function call(
		token: string | null,
		options: {
			slug?: string;
			authorization?: string;
			session?: string;
			tool?: string;
			id?: string;
			discover?: boolean;
		} = {},
	) {
		const method = options.discover ? "server/discover" : "tools/call";
		const tool = options.tool ?? "content_get";
		return app.request(
			"https://builder.tedix.dev/mcp",
			{
				method: "POST",
				headers: {
					Authorization: options.authorization ?? "Bearer service-secret",
					...(token !== null && {
						"X-Forwarded-Authorization": `Bearer ${token}`,
					}),
					"X-Tedix-Actor-Type": "external_agent",
					"X-Tedix-Actor-Id": principalId,
					"X-Tedix-Agent-Session-Id": options.session ?? sessionId,
					"X-Tedix-Connection-Label": options.slug ?? "landing",
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"MCP-Protocol-Version": "2026-07-28",
					"MCP-Method": method,
					...(!options.discover && { "MCP-Name": tool }),
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method,
					params: {
						...(!options.discover && {
							name: tool,
							arguments: {
								collection: "pages",
								id: options.id ?? "home",
								locale: "en",
							},
						}),
						_meta: {
							"io.modelcontextprotocol/protocolVersion": "2026-07-28",
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
				}),
			},
			cmsEnv,
		);
	}

	it("negotiates and reads a tenant page with a verified active agent session and records the agent actor", async () => {
		const { token, claims } = await issue();
		const discovery = await call(token, { discover: true });
		expect(await discovery.json()).toMatchObject({
			result: { capabilities: { tools: {} } },
		});
		const response = await call(token);
		expect(await response.json()).toMatchObject({
			result: { structuredContent: { data: { id: "home" } } },
		});
		expect(dispatch).toHaveBeenCalledTimes(1);
		const [read] = dispatch.mock.calls[0]!;
		expect(read.method).toBe("GET");
		expect(read.url).toBe(
			"https://landing.cms.tedix.dev/_emdash/api/content/pages/home?locale=en",
		);
		expect(read.headers.get("X-Tedix-CMS-Internal-Auth")).toBe(
			"cms-internal-secret",
		);
		expect(read.headers.get("Authorization")).toBeNull();
		expect(read.redirect).toBe("manual");
		expect(jwt.validateToken).not.toHaveBeenCalled();
		const requests = await Promise.all(
			apiFetch.mock.calls.map(([request]) => request.json()),
		);
		expect(requests).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					json: {
						organizationId,
						principalId,
						sessionId,
						fresh: true,
						clientRecordId: `session:${claims.jti}`,
					},
				}),
				expect.objectContaining({
					json: expect.objectContaining({
						actorId: principalId,
						actorType: "external_agent",
						metadata: expect.objectContaining({
							externalAgentSessionId: sessionId,
						}),
					}),
				}),
			]),
		);
	});

	it("denies cross-tenant, unsigned hop, invalid token, revoked session, and requests outside the authorized read", async () => {
		const { token } = await issue();
		expect((await call(token, { slug: "foreign" })).status).toBe(403);
		expect(
			(await call(token, { authorization: `Bearer ${token}` })).status,
		).toBe(401);
		expect((await call(null)).status).toBe(401);
		expect((await call("malformed")).status).toBe(401);
		expect((await call((await issue("wrong-secret")).token)).status).toBe(401);
		expect((await call(token, { session: "unrelated-session" })).status).toBe(
			401,
		);
		expect(
			(await call((await issue("service-secret", "mcp:work.read")).token))
				.status,
		).toBe(401);
		expect(
			await (await call(token, { tool: "content_update" })).json(),
		).toHaveProperty("error");
		expect(await (await call(token, { id: ".." })).json()).toMatchObject({
			result: { isError: true },
		});
		apiFetch.mockResolvedValueOnce(
			Response.json({ reason: "session_ended" }, { status: 403 }),
		);
		expect((await call(token)).status).toBe(401);
		expect(dispatch).not.toHaveBeenCalled();
	});
});

describe("built theme version service", () => {
	it("requires the matching internal service identity before reading build evidence", async () => {
		bundles.listTenantBundleVersions.mockClear();
		const cases: Record<string, string>[] = [
			{},
			{
				Authorization: "Bearer service-secret",
				"X-Tedix-Connection-Label": "other",
			},
		];
		for (const headers of cases) {
			const response = await app.request(
				"https://builder.tedix.dev/api/internal/deployments/acme/theme-version",
				{ headers },
				env,
			);
			expect(response.status).toBe(403);
		}
		expect(bundles.listTenantBundleVersions).not.toHaveBeenCalled();
	});
	it("reads only the active built release even when newer unpublished bundles exist", async () => {
		bundles.listTenantBundleVersions.mockResolvedValue([
			{ version: 3, isActive: false },
			{
				version: 2,
				isActive: true,
				sourceRevision: { kind: "artifacts_commit", value: "a".repeat(40) },
			},
		]);
		const release = { packages: { emdash: ["1.5.0"] } };
		const get = vi.fn(async () => ({ json: async () => release }));
		const response = await app.request(
			"https://builder.tedix.dev/api/internal/deployments/acme/theme-version",
			{
				headers: {
					Authorization: "Bearer service-secret",
					"X-Tedix-Connection-Label": "acme",
				},
			},
			{
				PLATFORM_SERVICE_TOKEN: "service-secret",
				BUNDLES_BUCKET: { get },
				DB: {},
			} as never,
		);
		expect(response.status).toBe(200);
		expect(get).toHaveBeenCalledExactlyOnceWith("acme/v2/theme-release.json");
		expect(await response.json()).toMatchObject({ active: { release } });
	});
});
