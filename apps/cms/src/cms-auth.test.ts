import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { exchangeToken } from "@tedix/auth/token-exchange";
import { getCmsTemplateSelection, listCmsFleetBundles } from "./agent/storage";
import { getSiteBuilderSandbox } from "./sandbox";
vi.mock("@cloudflare/sandbox", () => ({ DirectoryBackupGateway: class {} }));
vi.mock("@tedix/container-runtime/sandbox", () => ({
	NativeContainerSandbox: class {},
}));

vi.mock("./agent/storage", () => ({
	getCmsTemplateSelection: vi.fn(),
	listCmsFleetBundles: vi.fn(),
}));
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

import { authenticateRequest } from "./cms-auth";
import app from "./index";

const env = { PLATFORM_SERVICE_TOKEN: "service-secret" } as never;
const tediHeaders = {
	"X-Tedix-Tedi-Id": "cto-1",
	"X-Tedix-Tedi-Scopes": "mcp:content.admin platform:admin",
	"X-Tedix-Actor-Type": "tedi",
	"X-Tedix-Actor-Id": "cto-1",
	"X-Tedix-CMS-Site": "tedix",
};
function request(headers: Record<string, string>) {
	return new Request("https://builder.tedix.dev/mcp", { headers });
}

describe("CMS tedi platform delegation", () => {
	beforeEach(() => {
		jwt.validateToken.mockReset();
		jwt.validateToken.mockRejectedValue(new Error("Invalid token"));
	});

	it("returns a generic 401 for an invalid bearer token and logs only exception topology", async () => {
		jwt.validateToken.mockRejectedValueOnce(
			new Error("Validator details", { cause: new TypeError("Cause details") }),
		);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const response = await app.request(
				"https://builder.tedix.dev/api/image-generation/test-job",
				{ headers: { Authorization: "Bearer invalid-token" } },
				env,
			);
			expect(response.status).toBe(401);
			expect(await response.json()).toEqual({ error: "Invalid token" });
			expect(warn.mock.calls).toEqual([
				[
					{
						event: "cms.jwt_validation_failed",
						exception: { type: "Error", cause: { type: "TypeError" } },
					},
				],
			]);
		} finally {
			warn.mockRestore();
		}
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
		delete (headers as Partial<typeof headers>)["X-Tedix-CMS-Site"];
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

describe("CMS external-agent site tools", () => {
	const organizationId = "bbbbbbbb-0000-4000-8000-000000000001";
	const principalId = "bbbbbbbb-0000-4000-8000-000000000002";
	const sessionId = "bbbbbbbb-0000-4000-8000-000000000003";
	const audience = "https://example.test/mcp";
	const readScope = "mcp:content.read";
	const writeScope = "mcp:content.write";
	const adminScope = "mcp:content.admin";
	const headCommit = "a".repeat(40);
	const agentScopes = [readScope, writeScope, adminScope];
	let liveScopes: string[] = [readScope];
	let principalMetadata: Record<string, unknown> = {};
	let websiteReadApproved = false;
	const dispatch = vi.fn(async (_request: Request) =>
		Response.json({ success: true, data: { id: "home" } }),
	);
	const artifactsGet = vi.fn(async () => ({
		[Symbol.dispose]: vi.fn(),
		log: vi.fn(async () => [{ hash: headCommit }]),
		readCommit: vi.fn(async (hash: string) => ({
			hash,
			treeHash: "b".repeat(40),
		})),
	}));
	const apiFetch = vi.fn<(request: Request) => Promise<Response>>();
	const cmsEnv = {
		DB: {},
		API_SERVICE: { fetch: apiFetch },
		CMS_DISPATCH: { fetch: dispatch },
		ARTIFACTS: { get: artifactsGet },
		BUNDLES_BUCKET: { get: vi.fn(async () => null) },
		PLATFORM_SERVICE_TOKEN: "service-secret",
		CMS_INTERNAL_AUTH_TOKEN: "cms-internal-secret",
	} as never;

	beforeEach(() => {
		dispatch.mockClear();
		artifactsGet.mockClear();
		liveScopes = [readScope];
		principalMetadata = { allowedScopes: agentScopes };
		websiteReadApproved = false;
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
		apiFetch.mockReset().mockImplementation(async (request) => {
			const path = new URL(request.url).pathname;
			if (path.endsWith("/createEvent"))
				return Response.json({ json: { success: true } });
			if (path.endsWith("/resolveWorkItemAuthorization"))
				return Response.json({ json: { approved: websiteReadApproved } });
			return Response.json({
				json: {
					principal: {
						id: principalId,
						organizationId,
						credentialBindingType: "aih_m2m",
						metadata: principalMetadata,
					},
					session: { id: sessionId },
					credentialScopes: liveScopes,
				},
			});
		});
	});

	async function issue(secret = "service-secret", scopes = [readScope]) {
		return exchangeToken({
			subject: {
				sub: `external-agent-session:${sessionId}`,
				organizationId,
				scopes,
				expiresAt: Math.floor(Date.now() / 1000) + 60,
			},
			actor: `external-agent:${principalId}`,
			audience,
			allowedAudiences: [audience],
			requestedScopes: scopes,
			consentedScopes: scopes,
			actorEntitlement: scopes,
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
			args?: Record<string, unknown>;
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
					"X-Tedix-CMS-Site": options.slug ?? "landing",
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
							arguments: options.args ?? {
								collection: "pages",
								id: "home",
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

	function dispatched() {
		return dispatch.mock.calls.map(([request]) => ({
			method: request.method,
			url: request.url,
		}));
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

	it("requires website Work authorization before reading block schemas or media", async () => {
		const { token } = await issue();
		for (const [tool, args, path] of [
			["schema_list_block_types", {}, "/schema/block-types"],
			["schema_get_block_type", { slug: "hero" }, "/schema/block-types/hero"],
			["media_list", { limit: 3 }, "/media?limit=3"],
			["media_get", { id: "image-1" }, "/media/image-1"],
		] as const) {
			websiteReadApproved = false;
			dispatch.mockClear();
			expect(await (await call(token, { tool, args })).json()).toMatchObject({
				result: { isError: true },
			});
			expect(dispatch).not.toHaveBeenCalled();

			websiteReadApproved = true;
			expect(await (await call(token, { tool, args })).json()).toMatchObject({
				result: { structuredContent: { success: true } },
			});
			expect(dispatched()).toEqual([
				{
					method: "GET",
					url: `https://landing.cms.tedix.dev/_emdash/api${path}`,
				},
			]);
			const authorization = apiFetch.mock.calls
				.map(([request]) => request)
				.findLast((request) =>
					request.url.endsWith("/resolveWorkItemAuthorization"),
				);
			expect(await authorization!.clone().json()).toMatchObject({
				json: {
					organizationId,
					subjectId: principalId,
					websiteCall: { site: "landing", action: tool, sessionId },
				},
			});
		}
	});

	it("reads settings, collection schema, redirects and the 404 log on fixed routes with content read", async () => {
		const { token } = await issue();
		await call(token, { tool: "settings_get", args: {} });
		await call(token, {
			tool: "schema_get_collection",
			args: { slug: "posts" },
		});
		await call(token, {
			tool: "list_redirects",
			args: { enabled: true, limit: 20 },
		});
		await call(token, { tool: "get_redirect", args: { id: "rule-1" } });
		const log = await call(token, {
			tool: "list_404_log",
			args: { search: "/old", limit: 1, cursor: "c1" },
		});
		expect(await log.json()).toMatchObject({
			result: { structuredContent: { success: true } },
		});
		await call(token, { tool: "get_404_summary", args: { limit: 1 } });
		expect(dispatched()).toEqual([
			{
				method: "GET",
				url: "https://landing.cms.tedix.dev/_emdash/api/settings",
			},
			{
				method: "GET",
				url: "https://landing.cms.tedix.dev/_emdash/api/schema/collections/posts?includeFields=true",
			},
			{
				method: "GET",
				url: "https://landing.cms.tedix.dev/_emdash/api/redirects?enabled=true&limit=20",
			},
			{
				method: "GET",
				url: "https://landing.cms.tedix.dev/_emdash/api/redirects/rule-1",
			},
			{
				method: "GET",
				url: "https://landing.cms.tedix.dev/_emdash/api/redirects/404s?search=%2Fold&limit=1&cursor=c1",
			},
			{
				method: "GET",
				url: "https://landing.cms.tedix.dev/_emdash/api/redirects/404s/summary?limit=1",
			},
		]);
		expect(
			await (
				await call(token, {
					tool: "schema_get_collection",
					args: { slug: "../users" },
				})
			).json(),
		).toMatchObject({ result: { isError: true } });
		expect(dispatch).toHaveBeenCalledTimes(6);
	});

	it("changes settings and edits redirects only when the token and live session both hold content admin", async () => {
		const settings = {
			url: "https://tedix.dev",
			seo: { additionalSitemaps: ["/sitemap-docs.xml"] },
		};
		const redirect = { source: "/old", destination: "/new" };
		const write = (token: string) =>
			Promise.all([
				call(token, { tool: "settings_update", args: settings }),
				call(token, { tool: "create_redirect", args: redirect }),
				call(token, {
					tool: "update_redirect",
					args: { id: "rule-1", enabled: false },
				}),
				call(token, { tool: "delete_redirect", args: { id: "rule-2" } }),
			]);

		const read = await issue();
		for (const response of await write(read.token))
			expect(await response.json()).toHaveProperty("error");
		liveScopes = [readScope];
		const revoked = await issue("service-secret", [readScope, adminScope]);
		for (const response of await write(revoked.token))
			expect(await response.json()).toHaveProperty("error");
		expect(dispatch).not.toHaveBeenCalled();

		liveScopes = [readScope, adminScope];
		const { token } = await issue("service-secret", [readScope, adminScope]);
		await write(token);
		expect(
			await (
				await call(token, {
					tool: "create_redirect",
					args: { source: "//evil.example", destination: "/" },
				})
			).json(),
		).toMatchObject({ result: { isError: true } });
		const reservedId = await call(token, {
			tool: "delete_redirect",
			args: { id: "404s" },
		});
		expect(await reservedId.json()).toMatchObject({
			result: { isError: true },
		});
		const bodies = await Promise.all(
			dispatch.mock.calls.map(async ([request]) => ({
				method: request.method,
				url: request.url,
				body: request.body ? await request.json() : null,
			})),
		);
		expect(bodies).toEqual(
			expect.arrayContaining([
				{
					method: "POST",
					url: "https://landing.cms.tedix.dev/_emdash/api/settings",
					body: settings,
				},
				{
					method: "POST",
					url: "https://landing.cms.tedix.dev/_emdash/api/redirects",
					body: { ...redirect, type: 301, enabled: true },
				},
				{
					method: "PUT",
					url: "https://landing.cms.tedix.dev/_emdash/api/redirects/rule-1",
					body: { enabled: false },
				},
				{
					method: "DELETE",
					url: "https://landing.cms.tedix.dev/_emdash/api/redirects/rule-2",
					body: null,
				},
			]),
		);
		expect(bodies).toHaveLength(4);
	});

	it("reads fleet status for the connected site without opening a sandbox", async () => {
		const listFleet = vi.mocked(listCmsFleetBundles);
		listFleet.mockReset().mockResolvedValue([
			{
				slug: "landing",
				activeVersion: 7,
				latestVersion: 8,
				deployedAt: null,
				promptSummary: null,
				defaultLocale: "en",
				cmsDomain: null,
				publicSiteUrl: null,
				templateSlug: null,
			},
		]);
		vi.mocked(getSiteBuilderSandbox).mockClear();

		const { token } = await issue();
		const fleetStatus = (agentToken: string, args: Record<string, unknown>) =>
			call(agentToken, { tool: "theme_fleet_status", args });
		expect(await (await fleetStatus(token, {})).json()).toMatchObject({
			result: {
				structuredContent: {
					includeTemplateDiff: false,
					tenants: [{ slug: "landing", activeVersion: 7, staleActive: true }],
				},
			},
		});
		expect(listFleet).toHaveBeenCalledWith(expect.anything(), "landing");

		for (const args of [
			{ orgs: ["landing", "foreign"] },
			{ includeTemplateDiff: true },
		]) {
			expect(await (await fleetStatus(token, args)).json()).toMatchObject({
				result: { isError: true },
			});
		}
		liveScopes = [adminScope];
		const admin = await issue("service-secret", [adminScope]);
		expect(await (await fleetStatus(admin.token, {})).json()).toHaveProperty(
			"error",
		);
		expect(listFleet).toHaveBeenCalledTimes(1);
		expect(getSiteBuilderSandbox).not.toHaveBeenCalled();
	});

	it("exposes sandbox-free Artifacts theme tools by read, write and admin scope while keeping container writes denied", async () => {
		bundles.listTenantBundleVersions.mockResolvedValue([
			{
				version: 7,
				isActive: true,
				deployedAt: "2026-12-02T20:00:00.000Z",
				summary: "Active bundle",
				sourceRevision: { kind: "artifacts_commit", value: headCommit },
			},
		]);

		const { token: readToken } = await issue();
		expect(
			await (
				await call(readToken, { tool: "read_theme_artifact_head", args: {} })
			).json(),
		).toMatchObject({
			result: {
				structuredContent: { branch: "main", sourceCommit: headCommit },
			},
		});
		expect(artifactsGet).toHaveBeenCalledWith("cms-theme-landing");
		expect(
			await (
				await call(readToken, { tool: "theme_list_versions", args: {} })
			).json(),
		).toMatchObject({
			result: {
				structuredContent: {
					versions: [expect.objectContaining({ version: 7, active: true })],
				},
			},
		});
		for (const deniedTool of [
			"commit_theme_artifact_files",
			"stage_theme",
			"theme_deploy",
		]) {
			expect(
				await (await call(readToken, { tool: deniedTool, args: {} })).json(),
			).toHaveProperty("error");
		}

		// Revoked write scope on the live session still blocks write tools.
		liveScopes = [readScope];
		const { token: staleWriteToken } = await issue("service-secret", [
			readScope,
			writeScope,
		]);
		expect(
			await (
				await call(staleWriteToken, {
					tool: "commit_theme_artifact_files",
					args: { expectedHead: headCommit, message: "No-op", files: [] },
				})
			).json(),
		).toHaveProperty("error");

		// Active write scope reaches commit_theme_artifact_files validation,
		// while theme_deploy (admin) and sandbox writes stay absent.
		liveScopes = [readScope, writeScope];
		const { token: writeToken } = await issue("service-secret", [
			readScope,
			writeScope,
		]);
		expect(
			await (
				await call(writeToken, {
					tool: "commit_theme_artifact_files",
					args: { expectedHead: headCommit, message: "No-op", files: [] },
				})
			).json(),
		).toMatchObject({
			result: {
				isError: true,
				content: [
					{
						text: expect.stringContaining(
							"Provide between 1 and 20 theme file changes",
						),
					},
				],
			},
		});
		expect(
			await (await call(writeToken, { tool: "theme_deploy", args: {} })).json(),
		).toHaveProperty("error");

		liveScopes = [readScope, writeScope, adminScope];
		const { token: allToken } = await issue("service-secret", [
			readScope,
			writeScope,
			adminScope,
		]);
		for (const forbiddenTool of [
			"checkout_theme_artifact_source",
			"theme_write_file",
			"theme_build",
		]) {
			expect(
				await (await call(allToken, { tool: forbiddenTool, args: {} })).json(),
			).toHaveProperty("error");
		}
	});

	it("denies cross-tenant, unsigned hop, invalid token, revoked session, an agent without a scope list, and requests outside the authorized read", async () => {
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
			(await call((await issue("service-secret", ["mcp:work.read"])).token))
				.status,
		).toBe(401);
		expect(
			await (await call(token, { tool: "content_update" })).json(),
		).toHaveProperty("error");
		expect(
			await (
				await call(token, { args: { collection: "pages", id: ".." } })
			).json(),
		).toMatchObject({
			result: { isError: true },
		});
		apiFetch.mockResolvedValueOnce(
			Response.json({ reason: "session_ended" }, { status: 403 }),
		);
		expect((await call(token)).status).toBe(401);
		principalMetadata = {};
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
				"X-Tedix-CMS-Site": "other",
			},
			{
				Authorization: "Bearer service-secret",
				"X-Tedix-Connection-Label": "acme",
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
					"X-Tedix-CMS-Site": "acme",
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
