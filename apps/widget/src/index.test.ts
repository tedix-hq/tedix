import { describe, expect, it, vi } from "vite-plus/test";
import { createWidgetHandler } from "./index";

function handler(status = 200) {
	return createWidgetHandler({
		GIT_SHA: "0123456789abcdef",
		ASSETS: {
			fetch: vi.fn(
				async () =>
					new Response("embed", {
						status,
						headers: {
							"Content-Type": "application/javascript",
							"Cache-Control": "public, max-age=31536000, immutable",
						},
					}),
			),
		} as unknown as Fetcher,
	});
}

describe("white-label widget Worker", () => {
	it("never caches asset failures, even at immutable URLs", async () => {
		// Exercise each cache policy, both HTTP methods and both error classes.
		for (const [status, method, path] of [
			[404, "GET", `/v1/embed.${"a".repeat(64)}.js`],
			[503, "HEAD", `/v1/loader.${"b".repeat(64)}.js`],
			[410, "GET", "/v1/manifest.json"],
			[500, "HEAD", "/embed.js"],
			[404, "GET", "/other.js"],
		] as const) {
			const response = await handler(status)(
				new Request(`https://widget.tedix.dev${path}`, { method }),
			);
			expect(response.status, path).toBe(status);
			expect(response.headers.get("Cache-Control"), path).toBe("no-store");
			expect(response.headers.get("Access-Control-Allow-Origin"), path).toBe(
				"*",
			);
			expect(response.headers.get("X-Content-Type-Options"), path).toBe(
				"nosniff",
			);
		}
	});

	it("keeps the bare origin non-browsable", async () => {
		const response = await handler()(new Request("https://widget.tedix.dev/"));
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("");
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("X-Robots-Tag")).toBe(
			"noindex, nofollow, noarchive",
		);
	});

	it("reports its exact deployed SHA", async () => {
		const response = await handler()(
			new Request("https://widget.tedix.dev/health"),
		);
		expect(await response.json()).toEqual({
			status: "ok",
			deployedSha: "0123456789abcdef",
		});
	});

	it("revalidates the mutable v1 alias before selecting a bundle", async () => {
		const response = await handler()(
			new Request("https://widget.tedix.dev/v1/embed.js"),
		);
		expect(await response.text()).toBe("embed");
		expect(response.headers.get("Cache-Control")).toBe("no-cache");
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe(
			"cross-origin",
		);
	});

	it("reserves immutable caching for content-addressed bundles and loaders", async () => {
		const fetchAsset = handler();
		for (const name of ["embed", "loader"]) {
			const response = await fetchAsset(
				new Request(`https://widget.tedix.dev/v1/${name}.${"a".repeat(64)}.js`),
			);
			expect(response.headers.get("Cache-Control"), name).toBe(
				"public, max-age=31536000, immutable",
			);
		}
	});

	it("does not make lookalike bundle paths immutable", async () => {
		const response = await handler()(
			new Request("https://widget.tedix.dev/v1/embed.latest.js"),
		);
		expect(response.headers.get("Cache-Control")).toBe(
			"public, max-age=300, s-maxage=300",
		);
	});

	it("revalidates the manifest and mutable runtime and loader URLs", async () => {
		const fetchAsset = handler();
		for (const path of [
			"/v1/manifest.json",
			"/embed.js",
			"/loader.js",
			"/v1/loader.js",
		]) {
			const response = await fetchAsset(
				new Request(`https://widget.tedix.dev${path}`),
			);
			expect(response.headers.get("Cache-Control"), path).toBe("no-cache");
		}
	});
});
