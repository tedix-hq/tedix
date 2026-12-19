import { defineConfig } from "vite-plus";

export default defineConfig({
	test: {
		environment: "node",
		globalSetup: ["../../packages/db/src/test/postgres-global-setup.ts"],
		include: ["src/**/*.test.ts"],
	},
});
