import { describe, expect, it } from "vite-plus/test";
import { appRuntimeGuestRefusal } from "./app-runtime";
import { appRuntimeLoaderManifest } from "./app-runtime-loader";

describe("guest access to a runtime app", () => {
	it("refuses an Output holding connected data, or an unbound slot", () => {
		expect(
			appRuntimeGuestRefusal(
				[{ slot: "cards", operations: ["outputs.read"] }],
				new Map([["cards", { kind: "output", shareable: false } as const]]),
			),
		).toEqual({ slot: "cards", reason: "unshared_output" });
		expect(
			appRuntimeGuestRefusal(
				[{ slot: "later", operations: ["outputs.read"] }],
				new Map(),
			),
		).toEqual({ slot: "later", reason: "unshared_output" });
	});
});

describe("server module imports", () => {
	it("rewrites them without stalling on a long run of spaces", () => {
		const started = performance.now();
		const { modules } = appRuntimeLoaderManifest({
			"server.js": `import { a,\n b } from "./helper.ts";\nimport './setup.ts';\nimport { track } from "tedix:delta";\n// import${"\t".repeat(3_000)}`,
		});
		// Rescanning the run took about six seconds.
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(modules["server.js"]).toMatch(
			/^import \{ a,\n b \} from "\.\/helper\.js";\nimport '\.\/setup\.js';\nimport \{ track \} from "\.\/(?!.*tedix:delta)/,
		);
	});
});
