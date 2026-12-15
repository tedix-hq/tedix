import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";
import { wranglerCompatibilityDate } from "../../scripts/vite/task-config";

/**
 * The workerd lane: tests of API code that must run in the real Workers
 * runtime (`src/**\/*.workerd.test.ts`). Miniflare is configured inline so the
 * test gets none of the production bindings; only the compatibility date is
 * read from `wrangler.jsonc`, so the runtime matches the one the Worker ships
 * with.
 */
export default defineConfig({
	plugins: [
		cloudflareTest({
			miniflare: {
				compatibilityDate: wranglerCompatibilityDate(
					path.resolve(import.meta.dirname, "wrangler.jsonc"),
				),
				compatibilityFlags: ["nodejs_compat"],
				outboundService: (request) => {
					if (request.url === "https://gateway.example.test/v1/models")
						return Response.json({ data: [{ id: "fixture-model" }] });
					if (
						request.url === "https://gateway.example.test/v1/chat/completions"
					)
						return Response.json({ choices: [{ message: { content: "ok" } }] });
					throw new Error(`Unexpected outbound request: ${request.url}`);
				},
			},
		}),
	],
	test: {
		// workerd cannot read Vitest's on-disk module cache (default since 5.0.4).
		fsModuleCache: false,
		include: ["src/**/*.workerd.test.ts"],
	},
});
