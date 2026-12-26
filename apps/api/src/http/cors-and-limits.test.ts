import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { registerCorsAndLimits } from "./cors-and-limits";

afterEach(() => vi.restoreAllMocks());

it("logs a 4xx from a real route as an error but an unmatched probe at debug", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
	const app = new Hono<{ Bindings: CloudflareEnv }>();
	registerCorsAndLimits(app);
	app.get("/real", (c) => c.json({ error: "missing" }, 404));
	const env = { API_URL: "https://api.test" } as CloudflareEnv;

	const probe = await app.fetch(new Request("https://api.test/.env"), env);
	expect(probe.status).toBe(404);
	expect(probe.headers.has("X-Tedix-Unmatched-Route")).toBe(false);
	expect(warn).not.toHaveBeenCalled();
	expect(debug).toHaveBeenCalledWith(
		"[API] unmatched route",
		expect.objectContaining({
			event: "tedix.api.unmatched_route",
			path: "/.env",
		}),
	);

	const real = await app.fetch(new Request("https://api.test/real"), env);
	expect(real.status).toBe(404);
	expect(warn).toHaveBeenCalledWith(
		"[API] request failed",
		expect.objectContaining({
			event: "tedix.api.error",
			path: "/real",
			httpStatus: 404,
		}),
	);
});

it("serves internal requests without advertising a caller-supplied host", async () => {
	const app = new Hono<{ Bindings: CloudflareEnv }>();
	registerCorsAndLimits(app);
	app.post("/claim", (c) => c.body(null, 204));
	const claim = (env: Partial<CloudflareEnv>) =>
		app.fetch(
			new Request("https://internal.test/claim", { method: "POST" }),
			env as CloudflareEnv,
		);
	const local = await claim({});
	expect(local.status).toBe(204);
	expect(local.headers.has("Link")).toBe(false);
	const configured = await claim({ API_URL: "https://api.test" });
	expect(configured.headers.get("Link")).toContain(
		"<https://api.test/openapi.json>",
	);
});
