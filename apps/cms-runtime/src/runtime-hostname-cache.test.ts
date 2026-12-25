vi.mock("@tedix/db/queries/site-routing", () => ({
	getSiteRoutingPolicy: vi.fn(async () => null),
}));
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createExecutionContext } from "cloudflare:test";

const mocks = vi.hoisted(() => ({
	getSiteByActiveWwwAlias: vi.fn(),
	getSiteByHostname: vi.fn(),
	getSiteBySlug: vi.fn(),
}));

vi.mock("@tedix/db/queries/cms-sites/records", () => ({
	getCmsSiteByActiveWwwAlias: mocks.getSiteByActiveWwwAlias,
	getCmsSiteByHostname: mocks.getSiteByHostname,
	getCmsSiteBySlug: mocks.getSiteBySlug,
}));
vi.mock("./tenant-restore-fence", async (original) => ({
	...(await original<typeof import("./tenant-restore-fence")>()),
	withCmsRestoreResponsePermit: vi.fn(async (_db, _identity, run) => ({
		admitted: true,
		value: await run(),
	})),
}));

import cmsRuntime from "./index";
import { testCoreStore } from "./test-core-store";

beforeEach(() => {
	mocks.getSiteByHostname.mockReset().mockResolvedValue(null);
	mocks.getSiteByActiveWwwAlias.mockReset().mockResolvedValue(null);
	mocks.getSiteBySlug.mockReset().mockResolvedValue(null);
});

describe("CMS custom hostname routing", () => {
	it("does not serve a removed hostname from an isolate cache", async () => {
		const site = { id: "site-alpha", slug: "alpha", restoreEpoch: 0 };
		mocks.getSiteByHostname.mockResolvedValue(site);
		mocks.getSiteBySlug.mockResolvedValue(site);
		const env = {
			ENVIRONMENT: "production",
			...testCoreStore,
		} as never;
		const request = new Request("https://blog.example.com/");
		const first = await cmsRuntime.fetch(
			request,
			env,
			createExecutionContext(),
		);
		// The hostname resolves, but the test lacks tenant provider bindings.
		expect(first.status).toBe(503);
		expect(await first.text()).toContain("cms-runtime misconfigured");
		mocks.getSiteByHostname.mockResolvedValue(null);
		const removed = await cmsRuntime.fetch(
			request,
			env,
			createExecutionContext(),
		);
		expect(removed.status).toBe(404);
	});

	it("retries a failed site lookup instead of answering 503", async () => {
		mocks.getSiteByHostname.mockRejectedValueOnce(
			new Error("D1_ERROR: Network connection lost"),
		);
		const response = await cmsRuntime.fetch(
			new Request("https://blog.example.com/posts"),
			{ ENVIRONMENT: "production", ...testCoreStore } as never,
			createExecutionContext(),
		);
		expect(response.status).toBe(404);
		expect(mocks.getSiteByHostname.mock.calls.length).toBeGreaterThan(1);
	});

	it("does not replay a failed write", async () => {
		mocks.getSiteByHostname.mockRejectedValueOnce(
			new Error("D1_ERROR: Network connection lost"),
		);
		const response = await cmsRuntime.fetch(
			new Request("https://blog.example.com/contact", { method: "POST" }),
			{ ENVIRONMENT: "production", ...testCoreStore } as never,
			createExecutionContext(),
		);
		expect(response.status).toBe(503);
		expect(response.headers.get("X-Tedix-Cms-Unavailable")).toBe("transient");
		expect(mocks.getSiteByHostname).toHaveBeenCalledTimes(1);
	});

	it("redirects public GET and HEAD to the apex only while the www companion is active", async () => {
		mocks.getSiteByActiveWwwAlias.mockResolvedValue({
			customDomain: "example.com",
		});
		const env = { ...testCoreStore } as never;
		const url = "https://www.example.com/about/team?src=mail&v=2";
		for (const method of ["HEAD", "GET"]) {
			const response = await cmsRuntime.fetch(
				new Request(url, { method }),
				env,
				createExecutionContext(),
			);
			expect(response.status).toBe(301);
			expect(response.headers.get("location")).toBe(
				"https://example.com/about/team?src=mail&v=2",
			);
		}
		expect(mocks.getSiteByHostname).not.toHaveBeenCalled();
		mocks.getSiteByActiveWwwAlias.mockResolvedValue(null);
		const removed = await cmsRuntime.fetch(
			new Request(url),
			env,
			createExecutionContext(),
		);
		expect(removed.status).toBe(404);
	});

	it.each([
		"/_emdash/api/auth/session-broker/start",
		"/_tedix/webmcp/mcp",
		"/api/session",
		"/auth/callback",
		"/admin",
		"/login",
		"/.well-known/openid-configuration",
		"/%5Femdash/admin",
	])("does not redirect an editor or service path: %s", async (path) => {
		const response = await cmsRuntime.fetch(
			new Request(`https://www.example.com${path}`),
			{ ENVIRONMENT: "production", ...testCoreStore } as never,
			createExecutionContext(),
		);
		expect(response.status).toBe(404);
		expect(mocks.getSiteByActiveWwwAlias).not.toHaveBeenCalled();
	});

	it("does not redirect POST requests", async () => {
		const response = await cmsRuntime.fetch(
			new Request("https://www.example.com/posts/one", { method: "POST" }),
			{ ENVIRONMENT: "production", ...testCoreStore } as never,
			createExecutionContext(),
		);
		expect(response.status).toBe(404);
		expect(mocks.getSiteByActiveWwwAlias).not.toHaveBeenCalled();
	});
});
