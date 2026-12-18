import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { getApiClient, getBySlugWithTools, listByApp } = vi.hoisted(() => {
	const getByDomain = vi.fn();
	const getBySlugWithTools = vi.fn();
	const listByApp = vi.fn();
	return {
		getByDomain,
		getBySlugWithTools,
		listByApp,
		getApiClient: vi.fn(() => ({
			apps: { getByDomain, getBySlugWithTools },
			skills: { listByApp },
		})),
	};
});

vi.mock("./lib/api-client", () => ({ getApiClient }));
import { purgeAppResolutionCacheKeys } from "./resolution-cache";
import { handleWellKnown } from "./well-known";

function createEnv() {
	return {
		ENVIRONMENT: "development",
		MCP_URL: "https://mcp.tedix.tech",
		API_URL: "https://api.tedix.tech",
		MCP_UI_URL: "https://mcp-ui.tedix.tech",
		DESCOPE_AIH_BASE_URL: "https://api.descope.com",
		DEFAULT_APP_SLUG: "",
		// No API_SERVICE: the OAuth mcpConfig fetch falls back to the (mocked)
		// oRPC client, and is skipped entirely when app resolution fails.
	} as unknown as CloudflareEnv;
}

const HOST = "acme.mcp.tedix.tech";
beforeEach(() =>
	purgeAppResolutionCacheKeys(createEnv(), ["mcp-subdomain:acme"]),
);
const oauthUrl = new URL(
	"https://acme.mcp.tedix.tech/.well-known/oauth-protected-resource/mcp",
);
const skillIndexUrl = new URL(
	"https://acme.mcp.tedix.tech/.well-known/agent-skills/index.json",
);

function skill(params: {
	id: string;
	appId: string;
	slug: string;
	visibility?: "private" | "shared" | "org";
}) {
	return {
		id: params.id,
		organizationId: "org_acme",
		title: params.slug,
		slug: params.slug,
		description: `${params.slug} description`,
		content: `# ${params.slug}`,
		successCount: 0,
		failureCount: 0,
		revision: 1,
		visibility: params.visibility ?? ("org" as const),
		appId: params.appId,
	};
}

describe("public Agent Skills index", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("publishes only explicitly allowlisted skills from the serving app", async () => {
		getBySlugWithTools.mockResolvedValue({
			app: {
				id: "app_acme",
				name: "Acme",
				slug: "acme",
				primaryDomain: null,
				organizationId: "org_acme",
				visibility: "private",
				metadata: {
					mcpConfig: {
						publicSkillSlugs: ["public-guide", "private-guide", "other-tenant"],
					},
				},
			},
			tools: [],
		});
		listByApp.mockResolvedValue({
			skills: [
				skill({ id: "skill_public", appId: "app_acme", slug: "public-guide" }),
				skill({
					id: "skill_private",
					appId: "app_acme",
					slug: "private-guide",
					visibility: "private",
				}),
				skill({ id: "skill_other", appId: "app_other", slug: "other-tenant" }),
			],
		});

		const response = await handleWellKnown(skillIndexUrl, HOST, createEnv());
		expect(response?.status).toBe(200);
		expect(response?.headers.get("Cache-Control")).toBe("private, no-store");
		const body = (await response?.json()) as {
			skills: Array<{
				url: string;
				digest: string;
				frontmatter: { name: string };
			}>;
		};
		expect(body.skills).toHaveLength(1);
		expect(body.skills[0]).toMatchObject({
			url: `https://${HOST}/.well-known/agent-skills/public-guide/SKILL.md`,
			name: "public-guide",
			description: "public-guide description",
			frontmatter: { name: "public-guide" },
		});
		expect(listByApp).toHaveBeenCalledWith({
			appId: "app_acme",
			slugs: ["public-guide", "private-guide", "other-tenant"],
			limit: 3,
		});
		expect(getApiClient).toHaveBeenCalledWith({
			serviceFetch: undefined,
			orgId: "org_acme",
		});
		const published = body.skills[0]!;
		const markdown = await handleWellKnown(
			new URL(published.url),
			HOST,
			createEnv(),
		);
		expect(markdown?.status).toBe(200);
		const { sha256Digest } = await import("./mcp/skill-document");
		expect(await sha256Digest(await markdown!.text())).toBe(published.digest);
		for (const slug of ["private-guide", "other-tenant", "missing"]) {
			const hidden = await handleWellKnown(
				new URL(`https://${HOST}/.well-known/agent-skills/${slug}/SKILL.md`),
				HOST,
				createEnv(),
			);
			expect(hidden?.status).toBe(404);
		}
	});
});

describe("OAuth metadata scope advertisement", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.unstubAllGlobals();
	});

	/**
	 * Reproduces the invalid-scope login break end-to-end: Descope discovery is
	 * unavailable (so the D1 fallback is used) and the app's toolScopes carry
	 * granular tool-authorization scopes. Discovery must still advertise only
	 * scopes Descope can actually grant.
	 */
	it("never advertises tool-level sub-scopes when falling back to D1 toolScopes", async () => {
		// Descope discovery fails => loadDescopeSupportedScopes returns null.
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("nope", { status: 500 })),
		);
		getBySlugWithTools.mockResolvedValue({
			app: {
				id: "app_1",
				slug: "acme",
				metadata: {
					mcpConfig: {
						descopeResourceId: "res_1",
						toolScopes: {
							get_docs_file: ["mcp:content.read"],
							commit_docs_change: ["mcp:content.admin"],
							list_apps: ["mcp:apps.write"],
						},
					},
				},
			},
			tools: [],
		});

		const res = await handleWellKnown(oauthUrl, HOST, createEnv());
		expect(res?.status).toBe(200);
		expect(getBySlugWithTools).toHaveBeenCalledOnce();
		const body = (await res?.json()) as { scopes_supported: string[] };

		expect(body.scopes_supported).toEqual([
			"mcp:apps.write",
			"mcp:content.admin",
			"mcp:content.read",
		]);
	});

	it("falls back to stored scopes when the Descope lookup never resolves", async () => {
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		const timeoutSpy = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation(() => realTimeout(20));
		const fetchMock = vi.fn(
			(_url: unknown, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () =>
						reject(init.signal?.reason),
					);
				}),
		);
		vi.stubGlobal("fetch", fetchMock);
		getBySlugWithTools.mockResolvedValue({
			app: {
				id: "app_1",
				slug: "acme",
				metadata: {
					mcpConfig: {
						descopeResourceId: "res_1",
						toolScopes: { get_docs_file: ["mcp:content.read"] },
					},
				},
			},
			tools: [],
		});

		const res = await handleWellKnown(oauthUrl, HOST, createEnv());

		expect(fetchMock).toHaveBeenCalledOnce();
		expect(fetchMock.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
		expect(timeoutSpy).toHaveBeenCalledWith(3_000);
		timeoutSpy.mockRestore();
		expect(res?.status).toBe(200);
		const body = (await res?.json()) as { scopes_supported: string[] };
		expect(body.scopes_supported).toEqual(["mcp:content.read"]);
	});

	it("binds copied protected-resource overrides to the serving tenant host", async () => {
		getBySlugWithTools.mockResolvedValue({
			app: {
				id: "app_1",
				slug: "acme",
				metadata: {
					mcpConfig: {
						protectedResourceMetadata: {
							resource: "https://other-unified.mcp.tedix.dev/mcp",
							authorization_servers: ["https://auth.example.com"],
							scopes_supported: ["platform:admin"],
						},
					},
				},
			},
			tools: [],
		});
		const response = await handleWellKnown(oauthUrl, HOST, createEnv());
		expect(await response?.json()).toMatchObject({
			resource: "https://acme.mcp.tedix.tech/mcp",
			authorization_servers: ["https://auth.example.com"],
			scopes_supported: [],
		});
		expect(response?.headers.get("Cache-Control")).toBe("private, no-store");
		expect(response?.headers.has("Cache-Tag")).toBe(false);
	});
});
