import { createRequire } from "node:module";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	resolve: {
		alias: {
			// Only the global setup uses postgres.js, and it runs in Node; the Worker
			// conditions of this config would pick the build for Cloudflare sockets.
			postgres: createRequire(
				new URL("../../packages/db/package.json", import.meta.url),
			).resolve("postgres"),
		},
	},
	plugins: [
		cloudflareTest(({ inject }) => ({
			config: true,
			remoteBindings: false,
			miniflare: {
				bindings: {
					CORE_STORE: "postgres",
					CORE_DATABASE_URL: inject("coreDatabaseUrl"),
				},
			},
		})),
	],
	test: {
		globalSetup: ["../../packages/db/src/test/worker-postgres-global-setup.ts"],
		include: ["src/**/*.workerd.test.ts"],
		// workerd cannot read Vitest's on-disk module cache (default since 5.0.4).
		fsModuleCache: false,
	},
});
