import { defineConfig } from "drizzle-kit";

export default defineConfig({
	// Keep startup-heavy graph governance schemas directly addressable instead
	// of re-exporting them through the hot runtime barrel. Drizzle still owns the
	// complete canonical schema through this explicit source list.
	schema: [
		"./src/schema/git-commit-aliases.ts",
		"./src/schema/work-due.ts",
		"./src/schema/auth-context-cache.ts",
		"./src/schema/data-residency.ts",
		"./src/schema/deletion-inventory.ts",
		"./src/schema/routing-mode.ts",
		"./src/schema/kernel-requests.ts",
		"./src/schema/index.ts",
		"./src/schema/learning-feedback-measurements.ts",
		"./src/schema/graph-retrieval-benchmarks.ts",
		"./src/schema/memory-entities.ts",
		"./src/schema/os-gadget-state.ts",
		"./src/schema/os-collaborators.ts",
		"./src/schema/provider-events.ts",
		"./src/schema/personal-resource-delegations.ts",
		"./src/schema/calendar-coordinator.ts",
		"./src/schema/tedi-console.ts",
		"./src/schema/support.ts",
		"./src/schema/oidc-sessions.ts",
		"./src/schema/personal-agent-sessions.ts",
	],
	out: "./drizzle",
	dialect: "sqlite",
	casing: "snake_case",
	// Wrangler owns the native migration ledger; it is not product schema.
	tablesFilter: ["*", "!tedix_drizzle_migrations"],
});
