import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

/**
 * Serves the finished build of the app in the current folder. The app's own
 * Vite config would load every tool that made the build, which takes longer
 * and is not in the Mac app.
 */
export default defineConfig({
	plugins: [
		cloudflare({
			// Let the runtime allocate a free inspector port for concurrent stacks.
			inspectorPort: 0,
			// The local services share one state.
			persistState: { path: process.env.TEDIX_LOCAL_PERSIST_TO! },
		}),
	],
});
