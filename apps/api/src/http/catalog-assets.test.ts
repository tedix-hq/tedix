import { Hono } from "hono";
import { describe, expect, it, vi } from "vite-plus/test";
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

describe("public catalog assets", () => {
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
	it("retries one transient storage failure", async () => {
		const { app, env, get } = setup();
		get.mockRejectedValueOnce(new Error("R2 internal error"));
		const r = await app.request(
			"/catalog-assets/app_catalog/logo.png",
			{},
			env,
		);
		expect(r.status).toBe(200);
		expect(get).toHaveBeenCalledTimes(2);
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
