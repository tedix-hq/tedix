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
