import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { sharedTestConfig } from "../../scripts/vite/task-config";

const postgresTests = [
	"src/http/core-store-routing.test.ts",
	"src/jobs/agent-run-supervision.test.ts",
	"src/jobs/platform-cron-receipts.test.ts",
	"src/jobs/provider-credit-refresh.test.ts",
	"src/jobs/provider-spend-notices.test.ts",
	"src/jobs/routing-calibration.test.ts",
	"src/jobs/work-due.test.ts",
	"src/kernel/request-driver.test.ts",
	"src/kernel/request-home-native.test.ts",
	"src/kernel/request-home-source.test.ts",
	"src/kernel/request-local-source.test.ts",
	"src/kernel/request-target-readers.test.ts",
	"src/kernel/route-redrive.test.ts",
	"src/lib/approval-escalation-notify.test.ts",
	"src/lib/blueprint-landing.test.ts",
	"src/lib/os-share-app-runtime.test.ts",
	"src/lib/os-share-files.test.ts",
	"src/lib/os-share-redemption.test.ts",
	"src/rpc/personal-agent-session-audit.test.ts",
	"src/rpc/routers/adapter-bindings.authz.test.ts",
	"src/rpc/routers/app-adapters.authz.test.ts",
	"src/rpc/routers/app-gating.authz.test.ts",
	"src/rpc/routers/attention.db.test.ts",
	"src/rpc/routers/audit-export.test.ts",
	"src/rpc/routers/catalog-installability.test.ts",
	"src/rpc/routers/catalog/snapshot-import.test.ts",
	"src/rpc/routers/catalog/source-administration.test.ts",
	"src/rpc/routers/cognitive-runtime.orphan-sweep.test.ts",
	"src/rpc/routers/cognitive-runtime.test.ts",
	"src/rpc/routers/cognitive-workspace-skill-drafts.test.ts",
	"src/rpc/routers/connections-consumer-grants.test.ts",
	"src/rpc/routers/connections-resource-limits.test.ts",
	"src/rpc/routers/decision-graph-backfill.test.ts",
	"src/rpc/routers/decision-graph.test.ts",
	"src/rpc/routers/descope-aih.descope-failures.test.ts",
	"src/rpc/routers/harness.test.ts",
	"src/rpc/routers/kernel-runtime-access.test.ts",
	"src/rpc/routers/kernel-runtime-approved-writes.test.ts",
	"src/rpc/routers/kernel-runtime-child-evidence.test.ts",
	"src/rpc/routers/kernel-runtime-child-runs.test.ts",
	"src/rpc/routers/kernel-runtime-conversations.test.ts",
	"src/rpc/routers/kernel-runtime-delegation.test.ts",
	"src/rpc/routers/kernel-runtime-dispatch.test.ts",
	"src/rpc/routers/kernel-runtime-plans.test.ts",
	"src/rpc/routers/kernel-runtime-routing.test.ts",
	"src/rpc/routers/kernel-runtime-run-control.test.ts",
	"src/rpc/routers/kernel-runtime-run-sets.test.ts",
	"src/rpc/routers/kernel-runtime-transcript.test.ts",
	"src/rpc/routers/kernel-runtime.test.ts",
	"src/rpc/routers/kernel-runtime/attachment-storage.test.ts",
	"src/rpc/routers/mcp-owner-tool-approval.test.ts",
	"src/rpc/routers/mcp-server.descope-failures.test.ts",
	"src/rpc/routers/mcp-telemetry-readers.test.ts",
	"src/rpc/routers/memory-entities.test.ts",
	"src/rpc/routers/memory-graph-audit-scope.test.ts",
	"src/rpc/routers/organization-residency.test.ts",
	"src/rpc/routers/organizations-inbound-client-inventory.test.ts",
	"src/rpc/routers/organizations-list-pagination.test.ts",
	"src/rpc/routers/os-app-runtime.test.ts",
	"src/rpc/routers/os-archived-purge.test.ts",
	"src/rpc/routers/os-audit.test.ts",
	"src/rpc/routers/os-blueprint-apply.test.ts",
	"src/rpc/routers/os-collaborators.test.ts",
	"src/rpc/routers/os-doc-blueprint.test.ts",
	"src/rpc/routers/os-editor-blueprints.test.ts",
	"src/rpc/routers/os-share-reviews.test.ts",
	"src/rpc/routers/os-shares.test.ts",
	"src/rpc/routers/os-workspace-file-tools.test.ts",
	"src/rpc/routers/os-workspace-files.test.ts",
	"src/rpc/routers/os-workspace-link-connections.test.ts",
	"src/rpc/routers/os-workspace-memory-policy.test.ts",
	"src/rpc/routers/os-workspace-schedules.access.test.ts",
	"src/rpc/routers/os-workspace-schedules.test.ts",
	"src/rpc/routers/os-workspace-skill-links.test.ts",
	"src/rpc/routers/os-workspaces-blueprints.test.ts",
	"src/rpc/routers/os-workspaces-gadget-dispatch.test.ts",
	"src/rpc/routers/os-workspaces-outputs.test.ts",
	"src/rpc/routers/os-workspaces.authz.test.ts",
	"src/rpc/routers/os-workspaces.private.test.ts",
	"src/rpc/routers/os-workspaces.test.ts",
	"src/rpc/routers/personal-agent-discovery.test.ts",
	"src/rpc/routers/poppy-door-requests.test.ts",
	"src/rpc/routers/projects.portfolio-access.test.ts",
	"src/rpc/routers/sites.test.ts",
	"src/rpc/routers/support.test.ts",
	"src/rpc/routers/tedi-approvals.clear-expired.test.ts",
	"src/rpc/routers/tedi-console.test.ts",
	"src/rpc/routers/tedi-secrets-access.test.ts",
	"src/rpc/settings-audit.test.ts",
	"src/services/agent-decision-journal.test.ts",
	"src/services/agent-session-decision-import.integration.test.ts",
	"src/services/agent-session-request-ledger.test.ts",
	"src/services/core-store-access.test.ts",
	"src/services/d1-retention-archive.test.ts",
	"src/services/deadline-decisions.test.ts",
	"src/services/default-work-apps.test.ts",
	"src/services/deletion-inventory.test.ts",
	"src/services/lane-telemetry.test.ts",
	"src/services/models-dev-catalog.test.ts",
	"src/services/organization-storage-purge.test.ts",
	"src/services/os-blueprint-upgrade.app.test.ts",
	"src/services/os-default-workspace.test.ts",
	"src/services/os-workspace-output-writers.test.ts",
	"src/services/os-workspace-outputs.test.ts",
	"src/services/provisional-outcome-promotion.test.ts",
	"src/services/request-auto-filing.test.ts",
	"src/services/request-filing-settings.test.ts",
	"src/services/support-email.test.ts",
	"src/services/tool-schema-sync-incremental.test.ts",
	"src/services/tool-schema-sync.test.ts",
	"src/services/workspace-creation.test.ts",
	"src/services/workspace-document-purge.test.ts",
	"src/services/workspace-feed.test.ts",
	"src/services/workspace-resource-storage.test.ts",
	"src/webhooks/stripe-core-store.test.ts",
	"src/workflows/memory-reflection-workflow.test.ts",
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
