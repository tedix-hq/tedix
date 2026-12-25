import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			remoteBindings: false,
			// Every request opens a core store. These tests send no query, so the
			// lazy client never connects.
			miniflare: {
				bindings: { CORE_DATABASE_URL: "postgres://unused/tedix" },
			},
		}),
	],
	test: {
		include: ["src/**/*.workerd.test.ts"],
		// workerd cannot read Vitest's on-disk module cache (default since 5.0.4).
		fsModuleCache: false,
	},
});
