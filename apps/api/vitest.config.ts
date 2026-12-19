import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { sharedTestConfig } from "../../scripts/vite/task-config";

const postgresTests = [
	"src/rpc/personal-agent-session-audit.test.ts",
	"src/rpc/routers/adapter-bindings.authz.test.ts",
	"src/rpc/routers/app-adapters.authz.test.ts",
	"src/rpc/routers/app-gating.authz.test.ts",
	"src/rpc/routers/audit-export.test.ts",
	"src/rpc/routers/catalog-installability.test.ts",
	"src/rpc/routers/catalog/snapshot-import.test.ts",
	"src/rpc/routers/catalog/source-administration.test.ts",
	"src/rpc/routers/cognitive-runtime.orphan-sweep.test.ts",
	"src/rpc/routers/cognitive-runtime.test.ts",
	"src/rpc/routers/connections-consumer-grants.test.ts",
	"src/rpc/routers/connections-resource-limits.test.ts",
	"src/rpc/routers/decision-graph-backfill.test.ts",
	"src/rpc/routers/decision-graph.test.ts",
	"src/rpc/routers/descope-aih.descope-failures.test.ts",
	"src/rpc/routers/harness.test.ts",
	"src/rpc/routers/mcp-owner-tool-approval.test.ts",
	"src/rpc/routers/mcp-server.descope-failures.test.ts",
	"src/rpc/routers/mcp-telemetry-readers.test.ts",
	"src/rpc/routers/memory-entities.test.ts",
	"src/rpc/routers/memory-graph-audit-scope.test.ts",
	"src/rpc/routers/organization-residency.test.ts",
	"src/rpc/routers/organizations-inbound-client-inventory.test.ts",
	"src/rpc/routers/organizations-list-pagination.test.ts",
	"src/rpc/routers/personal-agent-discovery.test.ts",
	"src/rpc/routers/poppy-door-requests.test.ts",
	"src/rpc/routers/projects.portfolio-access.test.ts",
	"src/rpc/routers/sites.test.ts",
	"src/rpc/routers/support.test.ts",
	"src/rpc/routers/tedi-approvals.clear-expired.test.ts",
	"src/rpc/routers/tedi-secrets-access.test.ts",
	"src/rpc/settings-audit.test.ts",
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
