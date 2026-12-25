import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const workers = vi.hoisted(() => ({ env: {} as { ENVIRONMENT?: string } }));
vi.mock("cloudflare:workers", () => workers);

const lookup = vi.fn(async () => new Response("ip=192.0.2.1\ncolo=FRA\n"));

beforeEach(() => {
	vi.resetModules();
	lookup.mockClear();
	vi.stubGlobal("fetch", lookup);
});
afterEach(() => vi.unstubAllGlobals());

it("contacts no one when Tedix runs on this Mac", async () => {
	workers.env.ENVIRONMENT = "development";
	const { isolateColo } = await import("./colo");
	expect(isolateColo()).toBe("local");
	expect(isolateColo()).toBe("local");
	expect(lookup).not.toHaveBeenCalled();
});

it("names the data centre in production after one lookup", async () => {
	workers.env.ENVIRONMENT = "production";
	const { isolateColo } = await import("./colo");
	expect(isolateColo()).toBeUndefined();
	await vi.waitFor(() => expect(isolateColo()).toBe("FRA"));
	expect(lookup).toHaveBeenCalledTimes(1);
});
