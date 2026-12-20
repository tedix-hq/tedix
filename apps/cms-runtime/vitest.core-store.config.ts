import { defineConfig } from "vite-plus";

export default defineConfig({
	test: {
		include: ["test/core-store.test.ts", "test/*.core-store.test.ts"],
		maxWorkers: 1,
		globalSetup: ["../../packages/db/src/test/postgres-global-setup.ts"],
	},
});
