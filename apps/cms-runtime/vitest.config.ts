import { createRequire } from "node:module";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite-plus";
import { emdashVirtualStubs, runtimePermitDefines } from "./vite.config";

export default defineConfig({
	define: runtimePermitDefines,
	plugins: [
		tailwindcss(),
		cloudflareTest(({ inject }) => ({
			config: true,
			remoteBindings: false,
			miniflare: {
				bindings: {
					CORE_STORE: "postgres",
					CORE_DATABASE_URL: inject("coreDatabaseUrl"),
				},
				// The config binds the class and Workflows by this Worker's name. The
				// pool runs the Worker under its own runner name, so bind them locally.
				durableObjects: { DB_DO: { className: "EmDashDB", useSQLite: true } },
				workflows: {
					CMS_RECOVERY_WORKFLOW: {
						name: "cms-recovery-captures",
						className: "CmsRecoveryWorkflow",
					},
					CMS_SITE_RESTORE_WORKFLOW: {
						name: "cms-site-restore",
						className: "CmsSiteRestoreWorkflow",
					},
					CMS_PITR_SELF_TEST_WORKFLOW: {
						name: "cms-pitr-self-test",
						className: "CmsPitrSelfTestWorkflow",
					},
					CMS_SITE_RESTORE_DRILL_WORKFLOW: {
						name: "cms-site-restore-drill",
						className: "CmsSiteRestoreDrillWorkflow",
					},
				},
			},
		})),
	],
	resolve: {
		alias: {
			...emdashVirtualStubs,
			// Only the global setup uses postgres.js, and it runs in Node; the Worker
			// conditions of this config would pick the build for Cloudflare sockets.
			postgres: createRequire(
				new URL("../../packages/db/package.json", import.meta.url),
			).resolve("postgres"),
		},
	},
	test: {
		globalSetup: ["../../packages/db/src/test/worker-postgres-global-setup.ts"],
		include: ["src/**/*.test.ts"],
		// Concurrent EmDash module loading can starve the DB_DO startup hook.
		maxWorkers: 4,
		// workerd cannot read Vitest's on-disk module cache (default since 5.0.4).
		fsModuleCache: false,
	},
});
