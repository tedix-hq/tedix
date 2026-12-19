import { describe, expect, it } from "vite-plus/test";
import type { AgentRuntimeConformanceHarness } from "./conformance-harness";

export function describeSandboxConformance(
	harness: AgentRuntimeConformanceHarness,
	fresh: () => string,
): void {
	describe("sandbox", () => {
		it("returns the snippet's value and its console output", async () => {
			const result = await harness.withRuntime(fresh(), ({ sandbox }) =>
				sandbox.run({
					code: `console.log("working", { n: 1 }); return { sum: 1 + 2 };`,
				}),
			);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value).toEqual({ sum: 3 });
			expect(result.logs).toEqual(['log: working {"n":1}']);
			expect(result.truncated).toBe(false);
		});

		it("accepts a module with a default export", async () => {
			const result = await harness.withRuntime(fresh(), ({ sandbox }) =>
				sandbox.run({
					code: `export default async function (env) { return Object.keys(env).sort(); }`,
					bindings: [],
				}),
			);
			expect(result).toMatchObject({ ok: true, value: [] });
		});

		it("calls a binding through env", async () => {
			const result = await harness.withRuntime(fresh(), ({ sandbox }) =>
				sandbox.run({
					code: `return await env.${harness.adderBinding}.add(20, 22);`,
				}),
			);
			expect(result).toMatchObject({ ok: true, value: 42 });
		});

		it("exposes only the bindings a run asks for", async () => {
			const result = await harness.withRuntime(fresh(), ({ sandbox }) =>
				sandbox.run({
					code: `return typeof env.${harness.adderBinding};`,
					bindings: [],
				}),
			);
			expect(result).toMatchObject({ ok: true, value: "undefined" });
		});

		it("has no network", async () => {
			const result = await harness.withRuntime(fresh(), ({ sandbox }) =>
				sandbox.run({
					code: `const response = await fetch("https://example.com/"); return response.status;`,
				}),
			);
			expect(result.ok).toBe(false);
		});

		it("exposes no bindings through the importable env", async () => {
			// The bindings travel as the run call's argument, never through the
			// manifest env, so an import of `env` finds nothing to reach.
			const result = await harness.withRuntime(fresh(), ({ sandbox }) =>
				sandbox.run({
					code: `import { env } from "cloudflare:workers";\nexport default async () => Object.keys(env ?? {});`,
				}),
			);
			expect(result).toMatchObject({ ok: true, value: [] });
		});

		it("reports a thrown error with its logs", async () => {
			const result = await harness.withRuntime(fresh(), ({ sandbox }) =>
				sandbox.run({
					code: `console.warn("about to fail"); throw new Error("boom");`,
				}),
			);
			expect(result).toMatchObject({
				ok: false,
				reason: "error",
				logs: ["warn: about to fail"],
			});
			if (!result.ok) expect(result.error).toContain("boom");
		});

		it("stops at the time limit", async () => {
			const result = await harness.withRuntime(fresh(), ({ sandbox }) =>
				sandbox.run({
					code: `await new Promise((resolve) => setTimeout(resolve, 5000)); return 1;`,
					limits: { timeoutMs: 100 },
				}),
			);
			expect(result).toMatchObject({ ok: false, reason: "timeout" });
		});

		it("cuts a result past the size limit and says so", async () => {
			const result = await harness.withRuntime(fresh(), ({ sandbox }) =>
				sandbox.run({
					code: `return "x".repeat(1000);`,
					limits: { maxResultChars: 10 },
				}),
			);
			expect(result).toMatchObject({ ok: true, truncated: true });
			if (result.ok) expect(String(result.value)).toHaveLength(10);
		});
	});
}
