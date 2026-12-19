import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { registerCatalogAssets } from "./catalog-assets";
import { registerCorsAndLimits } from "./cors-and-limits";

function setup(allowed = true) {
	const object = {
		body: "logo",
		httpEtag: '"asset-etag"',
		writeHttpMetadata: (headers: Headers) =>
			headers.set("Content-Type", "image/svg+xml"),
	};
	const get = vi.fn(async (): Promise<typeof object | null> => object);
	const head = vi.fn(async () => ({ ...object, body: undefined }));
	const limit = vi.fn(async () => ({ success: allowed }));
	const env = {
		API_URL: "https://api.example",
		R2_BUCKET: { get, head },
		API_RATE_LIMITER: { limit },
	} as unknown as CloudflareEnv;
	const app = new Hono<{ Bindings: CloudflareEnv }>();
	registerCatalogAssets(app);
	return { app, env, get, head, limit };
}

function stubEdgeCache() {
	const stored = new Map<string, Response>();
	vi.stubGlobal("caches", {
		default: {
			match: async (key: Request) => stored.get(key.url)?.clone(),
			delete: async (key: Request) => stored.delete(key.url),
			put: async (key: Request, value: Response) => {
				stored.set(key.url, value);
			},
		},
	});
	const background: Promise<unknown>[] = [];
	const ctx = {
		waitUntil: (work: Promise<unknown>) => background.push(work),
		passThroughOnException: () => {},
		props: {},
	} as unknown as ExecutionContext;
	return { stored, ctx, settle: () => Promise.all(background) };
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("public catalog assets", () => {
	it("stores a GET in the edge cache and serves later reads without R2", async () => {
		const { app, env, get, head } = setup();
		const { stored, ctx, settle } = stubEdgeCache();
		const first = await app.request(
			"/catalog-assets/app_catalog/logo.png?v=1",
			{},
			env,
			ctx,
		);
		expect(await first.text()).toBe("logo");
		await settle();
		expect([...stored.keys()]).toEqual([
			"http://localhost/catalog-assets/app_catalog/logo.png",
		]);

		get.mockRejectedValue(new Error("R2 internal error"));
		head.mockRejectedValue(new Error("R2 internal error"));
		const cached = await app.request(
			"/catalog-assets/app_catalog/logo.png",
			{},
			env,
			ctx,
		);
		expect(cached.status).toBe(200);
		expect(await cached.text()).toBe("logo");
		expect(cached.headers.get("Content-Security-Policy")).toBe(
			"default-src 'none'; sandbox",
		);
		const probe = await app.request(
			"/catalog-assets/app_catalog/logo.png",
			{ method: "HEAD" },
			env,
			ctx,
		);
		expect(probe.status).toBe(200);
		expect(probe.headers.get("ETag")).toBe('"asset-etag"');
		expect(get).toHaveBeenCalledTimes(1);
		expect(head).not.toHaveBeenCalled();
	});
	it("falls back to R2 when the edge cache fails and stores nothing on a miss", async () => {
		const { app, env, get } = setup();
		const { ctx } = stubEdgeCache();
		vi.stubGlobal("caches", {
			default: {
				match: async () => {
					throw new Error("cache unavailable");
				},
				put: async () => {
					throw new Error("cache unavailable");
				},
			},
		});
		const r = await app.request(
			"/catalog-assets/app_catalog/logo.png",
			{},
			env,
			ctx,
		);
		expect(r.status).toBe(200);
		expect(await r.text()).toBe("logo");
		expect(get).toHaveBeenCalledTimes(1);

		const { stored, ctx: missCtx, settle } = stubEdgeCache();
		get.mockResolvedValueOnce(null);
		const missing = await app.request(
			"/catalog-assets/app_catalog/missing.png",
			{},
			env,
			missCtx,
		);
		expect(missing.status).toBe(404);
		await settle();
		expect(stored.size).toBe(0);
	});
	it("serves through the production origin middleware without admitting private paths", async () => {
		const { env, get } = setup();
		env.UNTRUSTED_CONTENT_ORIGIN = "https://artifacts.example";
		const app = new Hono<{ Bindings: CloudflareEnv }>();
		registerCorsAndLimits(app);
		registerCatalogAssets(app);
		expect(
			(
				await app.request(
					"https://artifacts.example/catalog-assets/app-assets/icon.png",
					{},
					env,
				)
			).status,
		).toBe(200);
		get.mockClear();
		expect(
			(
				await app.request(
					"https://artifacts.example/catalog-assets/os-output-revisions/private.gz",
					{},
					env,
				)
			).status,
		).toBe(404);
		expect(get).not.toHaveBeenCalled();
	});
	it("serves the asset when the rate limiter throws", async () => {
		const { app, env, limit } = setup();
		limit.mockRejectedValueOnce(new Error("limiter unavailable"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const r = await app.request(
			"/catalog-assets/app_catalog/logo.png",
			{},
			env,
		);
		expect(r.status).toBe(200);
		expect(await r.text()).toBe("logo");
		warn.mockRestore();
	});
	it("waits briefly before retrying one transient storage failure", async () => {
		vi.useFakeTimers();
		const { app, env, get } = setup();
		get.mockRejectedValueOnce(new Error("R2 internal error"));
		const pending = app.request(
			"/catalog-assets/app_catalog/logo.png",
			{},
			env,
		);
		await vi.advanceTimersByTimeAsync(49);
		expect(get).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(101);
		const r = await pending;
		expect(r.status).toBe(200);
		expect(get).toHaveBeenCalledTimes(2);
	});
	it("serves stale GET and HEAD only on errors and forgets a confirmed deletion", async () => {
		vi.useFakeTimers();
		const { app, env, get, head } = setup();
		const { ctx, settle } = stubEdgeCache();
		const path = "/catalog-assets/app_catalog/logo.png";
		await app.request(path, {}, env, ctx);
		await settle();
		vi.setSystemTime(Date.now() + 3600_000);
		get.mockRejectedValue(new Error("R2 unavailable"));
		head.mockRejectedValue(new Error("R2 unavailable"));
		for (const method of ["GET", "HEAD"]) {
			const pending = app.request(path, { method }, env, ctx);
			await vi.advanceTimersByTimeAsync(150);
			const response = await pending;
			expect(response.status).toBe(200);
			expect(response.headers.get("Cache-Control")).toBe("public, max-age=0");
			expect(response.headers.get("ETag")).toBe('"asset-etag"');
			expect(await response.text()).toBe(method === "GET" ? "logo" : "");
		}
		expect(get).toHaveBeenCalledTimes(3);
		expect(head).toHaveBeenCalledTimes(2);
		get.mockResolvedValueOnce(null);
		expect((await app.request(path, {}, env, ctx)).status).toBe(404);
		await settle();
		const pending = app.request(path, {}, env, ctx);
		await vi.advanceTimersByTimeAsync(150);
		expect((await pending).status).toBe(503);
	});
	it.each(["GET", "HEAD"])(
		"returns 503 when %s storage reads keep failing",
		async (method) => {
			const { app, env, get, head } = setup();
			get.mockRejectedValue(new Error("R2 internal error"));
			head.mockRejectedValue(new Error("R2 internal error"));
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const r = await app.request(
				"/catalog-assets/app_catalog/logo.png",
				{ method },
				env,
			);
			expect(r.status).toBe(503);
			expect(r.headers.get("Retry-After")).toBe("5");
			expect(error).toHaveBeenCalledWith(
				expect.objectContaining({
					event: "catalog_assets.storage_read_failed",
				}),
			);
			error.mockRestore();
		},
	);
	it.each([
		"os-output-revisions/v1/org/private.gz",
		"audit-exports/v1/private.jsonl.gz",
		"app_catalog/%2e%2e%2fos-output-revisions/private.gz",
		"app_catalog/%252e%252e/private.gz",
		"app_catalog/example%5c..%5cprivate",
		"app_catalog/%00private",
		"app_catalog/%ZZ",
	])(
		"rejects private or ambiguous key %s before storage access",
		async (key) => {
			const { app, env, get, head } = setup();
			const r = await app.request(`/catalog-assets/${key}`, {}, env);
			expect(r.status).toBe(404);
			expect(get).not.toHaveBeenCalled();
			expect(head).not.toHaveBeenCalled();
		},
	);
});
