import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const { getApiClient, getBySlugWithTools, listByApp, poppyResource } =
	vi.hoisted(() => {
		const getBySlugWithTools = vi.fn();
		const listByApp = vi.fn();
		const poppyResource = vi.fn();
		return {
			poppyResource,
			getBySlugWithTools,
			listByApp,
			getApiClient: vi.fn(() => ({
				apps: { getBySlugWithTools },
				skills: { listByApp },
				osTenant: { personalAgentResource: poppyResource },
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
				skill({ id: "skill_unlisted", appId: "app_acme", slug: "unlisted" }),
			],
		});

		const response = await handleWellKnown(skillIndexUrl, HOST, createEnv());
		expect(response?.status).toBe(200);
		expect(response?.headers.get("Cache-Control")).toBe("private, no-store");
		const body = (await response?.json()) as {
			skills: Array<{
				url: string;
				digest: string;
			}>;
		};
		expect(body.skills).toHaveLength(1);
		expect(body.skills[0]).toMatchObject({
			url: `https://${HOST}/.well-known/agent-skills/public-guide/SKILL.md`,
			name: "public-guide",
			description: expect.any(String),
			frontmatter: { name: "public-guide" },
		});
		expect(listByApp).toHaveBeenCalledWith(
			expect.objectContaining({ appId: "app_acme" }),
		);
		expect(getApiClient).toHaveBeenCalledWith(
			expect.objectContaining({ orgId: "org_acme" }),
		);
		const published = body.skills[0]!;
		const markdown = await handleWellKnown(
			new URL(published.url),
			HOST,
			createEnv(),
		);
		expect(markdown?.status).toBe(200);
		const { sha256Digest } = await import("./mcp/skill-document");
		expect(await sha256Digest(await markdown!.text())).toBe(published.digest);
		for (const slug of ["private-guide", "other-tenant", "unlisted"]) {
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
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	async function expectStoredScopes() {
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
		const body = (await res?.json()) as { scopes_supported: string[] };

		expect(body.scopes_supported).toEqual([
			"mcp:apps.write",
			"mcp:content.admin",
			"mcp:content.read",
		]);
	}

	it("advertises stored granular scopes when Descope returns an error", async () => {
		vi.stubGlobal("fetch", async () => new Response(null, { status: 500 }));
		await expectStoredScopes();
	});

	it("falls back to stored scopes when the Descope lookup never resolves", async () => {
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(20));
		const fetchMock = vi.fn(
			(_url: unknown, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () =>
						reject(init.signal?.reason),
					);
				}),
		);
		vi.stubGlobal("fetch", fetchMock);
		await expectStoredScopes();
		expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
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

	it("names the organization's Poppy issuer for its public app only", async () => {
		const app = (authMode: string) => ({
			app: {
				id: "app_1",
				slug: "acme",
				organizationId: "org_acme",
				metadata: { mcpConfig: { authMode } },
			},
			tools: [],
		});
		poppyResource.mockResolvedValue({
			resource: "https://acme.mcp.tedix.tech/mcp",
			authorizationServer: "https://api.tedix.tech/poppy/issuer/org_acme",
			scopes: ["poppy:mcp"],
		});
		getBySlugWithTools.mockResolvedValue(app("public"));
		const response = await handleWellKnown(oauthUrl, HOST, createEnv());
		expect(await response?.json()).toMatchObject({
			resource: "https://acme.mcp.tedix.tech/mcp",
			authorization_servers: ["https://api.tedix.tech/poppy/issuer/org_acme"],
		});
		expect(response?.headers.get("Cache-Control")).toBe("private, no-store");

		purgeAppResolutionCacheKeys(createEnv(), ["mcp-subdomain:acme"]);
		getBySlugWithTools.mockResolvedValue(app("authenticated"));
		poppyResource.mockClear();
		const other = await handleWellKnown(oauthUrl, HOST, createEnv());
		expect(other?.status).toBe(404);
		expect(poppyResource).not.toHaveBeenCalled();
	});
});
