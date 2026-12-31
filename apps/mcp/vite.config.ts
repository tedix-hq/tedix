import path from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, lazyPlugins } from "vite-plus";

// `bun run-local` sets this to its loopback Postgres; the core store then
// matches the local API's.
const localCoreDatabaseUrl = process.env.TEDIX_LOCAL_CORE_DATABASE_URL?.trim();

export default defineConfig({
	// As on gateway-auth, reduce cold parsing while retaining diagnostic names.
	build: {
		minify: true,
		rolldownOptions: { output: { keepNames: true } },
	},
	plugins: lazyPlugins(() => [
		cloudflare({
			...(localCoreDatabaseUrl
				? {
						config: (loaded) => ({
							...loaded,
							worker: {
								...loaded.worker,
								env: {
									...loaded.worker.env,
									CORE_STORE: { type: "text", value: "postgres" },
									CORE_DATABASE_URL: {
										type: "text",
										value: localCoreDatabaseUrl,
									},
								},
							},
						}),
					}
				: {}),
			// Let the runtime allocate a free inspector port for concurrent stacks.
			inspectorPort: 0,
			// Local D1 state is shared with apps/api; a launcher may relocate it.
			persistState: {
				path: path.resolve(
					process.env.TEDIX_LOCAL_PERSIST_TO ||
						path.resolve(__dirname, "../../.wrangler/state"),
				),
			},
		}),
	]),
	resolve: { alias: { "@": path.resolve(__dirname, "src") } },
	server: {
		port: 3000,
	},
});
