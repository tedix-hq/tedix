// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vite-plus/test";
import { runLoader } from "./loader-harness";

const TENANT = { tedixTenant: "acme" };

describe("Tedix embed loader", () => {
	it("keeps early host calls and subscription changes for runtime replay", async () => {
		const early = ["context", { pathname: "/orders" }];
		const { Tedix } = await runLoader({
			before: () =>
				((window as unknown as { Tedix: unknown }).Tedix = { q: [early] }),
		});
		const ready = vi.fn();
		const unsubscribe = Tedix.on("ready", ready);
		unsubscribe();
		expect(Tedix.q).toEqual([
			early,
			["on", "ready", ready],
			["off", "ready", ready],
		]);
	});

	it("loads the default runtime only when the configured launcher is clicked", async () => {
		const loader = await runLoader();
		expect(loader.shell()).toBeNull();
		loader.Tedix.init({ tenant: "acme" });
		expect(loader.runtime()).toBeNull();
		loader.launcher()!.click();
		expect(loader.runtime()?.src).toBe("https://widget.tedix.dev/embed.js");
		expect(loader.Tedix.q).toContainEqual(["open"]);
	});

	it("loads the configured runtime URL for idle preload", async () => {
		const loader = await runLoader({
			dataset: {
				...TENANT,
				tedixPreload: "idle",
				tedixRuntime: "https://cdn.example/r.js",
			},
		});
		expect(loader.runtime()?.src).toBe("https://cdn.example/r.js");
		expect(loader.runtime()?.crossOrigin).toBe("anonymous");
	});

	it("still loads the runtime after the host removed the loader tag", async () => {
		const loader = await runLoader({ dataset: { tedixPreload: "open" } });
		loader.script.remove();
		loader.Tedix.init({ tenant: "acme" });
		expect(loader.runtime()?.isConnected).toBe(true);
	});

	it("boots static embeds and removes the shell when the runtime takes over", async () => {
		const loader = await runLoader({ dataset: TENANT });
		expect(loader.Tedix.q[0]).toEqual(["boot", { script: loader.script }]);
		expect(loader.shell()).not.toBeNull();
		window.dispatchEvent(new Event("tedix:ready"));
		expect(loader.shell()).toBeNull();
	});

	it("keeps the active widget when a duplicate loader runs", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const first = await runLoader();
			const second = await runLoader({ keepPage: true });
			expect(second.Tedix).toBe(first.Tedix);
		} finally {
			warn.mockRestore();
		}
	});

	it("hands a static embed straight to a runtime that is already loaded", async () => {
		const boot = vi.fn();
		const loader = await runLoader({
			dataset: TENANT,
			before: () =>
				((window as unknown as { Tedix: unknown }).Tedix = {
					runtimeLoaded: true,
					boot,
				}),
		});
		expect(boot).toHaveBeenCalledWith({ script: loader.script });
		expect(loader.shell()).toBeNull();
	});

	it("emits a typed load failure, rejects waiting calls, and lets the visitor retry", async () => {
		const loader = await runLoader({ dataset: TENANT });
		const failures: unknown[] = [];
		window.addEventListener(
			"tedix:error",
			(event) => failures.push((event as CustomEvent).detail),
			{ once: true },
		);
		loader.launcher()!.click();
		const answer = loader.Tedix.ask("Hello");
		const failedRuntime = loader.runtime()!;
		failedRuntime.dispatchEvent(new Event("error"));
		await expect(answer).rejects.toMatchObject({ code: "runtime_load_failed" });
		expect(failures).toEqual([
			expect.objectContaining({
				code: "runtime_load_failed",
				phase: "runtime",
			}),
		]);
		expect(loader.launcher()!.hasAttribute("aria-busy")).toBe(false);
		loader.launcher()!.click();
		expect(loader.Tedix.q).toContainEqual(["boot", { script: loader.script }]);
		expect(
			Array.from(document.scripts).some(
				(script) =>
					script !== failedRuntime && script.src === failedRuntime.src,
			),
		).toBe(true);
	});

	it("defers early calls, then cancels the in-flight widget on shutdown so another account can boot", async () => {
		const loader = await runLoader();
		const { Tedix } = loader;
		Tedix.open();
		const answer = Tedix.ask("Hello");
		expect(loader.runtime()).toBeNull();

		const config = { tenant: "acme" };
		Tedix.init(config);
		expect(Tedix.q).toMatchObject([
			["init", config],
			["open"],
			{ method: "ask", args: ["Hello"] },
		]);
		expect(loader.runtime()).not.toBeNull();

		Tedix.shutdown();
		await expect(answer).rejects.toMatchObject({ code: "widget_shutdown" });
		expect(loader.runtime()).toBeNull();
		expect(loader.shell()).toBeNull();
		expect(Tedix.q).toEqual([]);
		const next = await runLoader({
			keepPage: true,
			dataset: { tedixTenant: "other-account" },
		});
		expect(next.Tedix).not.toBe(Tedix);
		expect(next.Tedix.q).toEqual([["boot", { script: next.script }]]);
		expect(next.shell()).not.toBeNull();
	});
});
