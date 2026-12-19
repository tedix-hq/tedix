import { defineConfig } from "vite-plus";
import { sharedTestConfig } from "../../scripts/vite/task-config";

export default defineConfig({
	test: {
		...sharedTestConfig,
		globalSetup: ["../../packages/db/src/test/postgres-global-setup.ts"],
	},
});
