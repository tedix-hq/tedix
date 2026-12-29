import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";
import docsRuntime from "./index";
import { getRuntimeDocsSiteBySlug } from "./site-adapter";

vi.mock("@tedix/db/core-store/scope", () => ({
	coreQueryDb: vi.fn(),
	withCoreStore: (_env: unknown, run: () => unknown) => run(),
}));
vi.mock("./site-adapter", () => ({
	getRuntimeDocsSiteBySlug: vi.fn(),
}));

// The runtime exposes a module Worker's default object handler here, while the
// generated loopback type only enumerates RPC-compatible named exports.
const worker = (exports as typeof exports & { default: Fetcher }).default;

const runtimeEnv = {
	DOCS_BUILDS: undefined as unknown as R2Bucket,
	ENVIRONMENT: "test",
	GIT_SHA: "test",
	DOCS_BASE_DOMAIN: "docs.tedix.dev",
	DOCS_ROOT_SITE_SLUG: "root-docs",
	DOCS_HOST_ALIASES: '{"help.tedix.dev":"root-docs"}',
	DESCOPE_PROJECT_ID: "test",
	DESCOPE_BASE_URL: "https://auth.tedix.dev",
};

describe("docs runtime Worker boundary", () => {
	it("serves health through the real workerd entry", async () => {
		const response = await worker.fetch("https://docs.tedix.dev/health");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			// Builds stamp GIT_SHA, else GITHUB_SHA (set on Actions), else "unknown".
			deployedSha: expect.stringMatching(/^(?:unknown|[0-9a-f]{40})$/),
			service: "docs-runtime",
			status: "ok",
		});
	});

	it("rejects unsupported methods before storage access", async () => {
		const response = await worker.fetch("https://docs.tedix.dev/", {
			method: "POST",
		});

		expect(response.status).toBe(405);
		expect(response.headers.get("Allow")).toBe("GET, HEAD");
	});

	it("confirms only exact routes to the named active public build", async () => {
		const site = {
			id: "site-1",
			orgSlug: "example",
			slug: "root-docs",
			status: "active",
			accessMode: "public",
			activeBuildId: "build-1",
			descopeTenantId: null,
		} as const;
		const load = vi.mocked(getRuntimeDocsSiteBySlug);
		load.mockImplementation(async (_db, slug) =>
			slug === site.slug ? site : null,
		);
		const lookup = (hostname: string, siteId: string = site.id) => {
			const url = new URL(
				"https://docs.tedix.dev/.well-known/tedix-docs-route",
			);
			url.search = new URLSearchParams({ hostname, siteId }).toString();
			return docsRuntime.fetch(
				new Request(url, { method: "HEAD" }),
				runtimeEnv,
			);
		};

		expect((await lookup("docs.tedix.dev")).status).toBe(204);
		const alias = await lookup("help.tedix.dev");
		expect(alias.status).toBe(204);
		expect(alias.headers.get("Cache-Control")).toBe("no-store");
		expect((await lookup("help.tedix.dev", "another-site")).status).toBe(404);
		expect((await lookup("api.tedix.dev")).status).toBe(404);
		load.mockResolvedValueOnce({ ...site, activeBuildId: null });
		expect((await lookup("help.tedix.dev")).status).toBe(404);
		load.mockResolvedValueOnce({ ...site, accessMode: "organization" });
		expect((await lookup("help.tedix.dev")).status).toBe(404);
		load.mockReset();
	});

	it("keeps request and configuration content out of failure logs", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const response = await docsRuntime.fetch(
				new Request("https://docs.tedix.dev/private?key=request-secret"),
				{
					...runtimeEnv,
					DOCS_HOST_ALIASES: "{config-secret",
				},
			);
			expect(response.status).toBe(500);
			expect(log).toHaveBeenCalledWith({
				component: "docs-runtime",
				message: "Docs runtime request failed",
				event: "docs.request.failed",
				failure: { name: "SyntaxError" },
			});
			expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret|key=|stack/i);
		} finally {
			log.mockRestore();
		}
	});
});
