import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { sharedTestConfig } from "../../scripts/vite/task-config";

const postgresTests = [
	"src/rpc/routers/cognitive-runtime.orphan-sweep.test.ts",
	"src/rpc/routers/cognitive-runtime.test.ts",
	"src/rpc/routers/mcp-owner-tool-approval.test.ts",
	"src/services/tool-schema-sync.test.ts",
];
const excludes = [
	"**/node_modules/**",
	"**/dist/**",
	"src/**/*.workerd.test.ts",
];

export default defineConfig({
	resolve: {
		alias: {
			// `agents/observability/ai` (the span wrapper behind
			// `src/lib/traced-ai.ts`) imports `cloudflare:workers`, which exists
			// only at Worker runtime. Without this alias every node test that
			// imports a kernel router fails to collect.
			"cloudflare:workers": fileURLToPath(
				new URL("./test/stubs/cloudflare-workers.ts", import.meta.url),
			),
		},
	},
	test: {
		projects: [
			{
				extends: true,
				// Real-runtime tests run from vitest.workerd.config.ts.
				test: { name: "node", exclude: [...excludes, ...postgresTests] },
			},
			{
				extends: true,
				test: {
					name: "postgres",
					include: postgresTests,
					globalSetup: "../../packages/db/src/test/postgres-global-setup.ts",
				},
			},
		],
		// A package-local config REPLACES the root one rather than merging, so the
		// shared bounds have to be spread back in or this suite silently drops to
		// vitest's 5s default. See scripts/vite/task-config.ts.
		...sharedTestConfig,
		// Shared machines admit several suite jobs at once. Keep OpenAPI/schema
		// generation from competing with three more workers inside the same slot.
		maxWorkers: 1,
		server: {
			deps: {
				// These packages import `cloudflare:workers` directly.
				// Externalized it reaches Node's resolver, which rejects the scheme
				// before the alias above can apply; inlined it goes through Vite.
				inline: ["agents", "@cloudflare/codemode"],
			},
		},
	},
});
