import path from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, lazyPlugins } from "vite-plus";

export default defineConfig({
	// The Worker build defaults to unminified SSR output. Keep diagnostic
	// names while reducing the JavaScript a cold grant check has to parse.
	build: {
		minify: true,
		rolldownOptions: { output: { keepNames: true } },
	},
	plugins: lazyPlugins(() => [
		cloudflare({
			inspectorPort: 19262,
			persistState: { path: path.resolve(__dirname, "../../.wrangler/state") },
		}),
	]),
	server: {
		port: 3033,
	},
});
