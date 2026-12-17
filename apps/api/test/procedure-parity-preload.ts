import { plugin } from "bun";
import * as bunTest from "bun:test";

// Use the same test files and Worker stub as the Vitest suite. Bun loads the
// router graph directly, avoiding per-module transforms in the push gate.
plugin({
	name: "API procedure parity test imports",
	setup(builder) {
		builder.module("vite-plus/test", () => ({
			exports: bunTest,
			loader: "object",
		}));
		builder.module("cloudflare:workers", () => ({
			exports: require("./stubs/cloudflare-workers.ts"),
			loader: "object",
		}));
	},
});
