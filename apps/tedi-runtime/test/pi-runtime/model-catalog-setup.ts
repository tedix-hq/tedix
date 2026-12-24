import { env } from "cloudflare:workers";
import { beforeAll } from "vite-plus/test";
import {
	osApprovalRules,
	osApprovalPolicyRevisions,
} from "@tedix/db/schema/os-approval-rules";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";

// Isolated Worker fixtures use scripted adapters, but exercise the real D1
// publication reader when configuring native facets. No deployed model roster.
beforeAll(async () => {
	const db = (env as unknown as { DB: D1Database }).DB;
	for (const table of [osApprovalRules, osApprovalPolicyRevisions])
		for (const ddl of tableDdl(table))
			await db
				.prepare(
					ddl
						.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")
						.replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS "),
				)
				.run();
	await db
		.prepare(`CREATE TABLE IF NOT EXISTS policy_packs (
 id TEXT PRIMARY KEY, organization_id TEXT, slug TEXT, scope TEXT, target TEXT,
 status TEXT, version INTEGER, published_at TEXT, published_by TEXT, definition TEXT
 )`)
		.run();
	// Runtime admission reads the organization's runner policy; none is saved.
	await db
		.prepare(`CREATE TABLE IF NOT EXISTS runner_policy_revisions (
 organization_id TEXT, revision INTEGER, policy TEXT, updated_at TEXT,
 updated_by TEXT, reason TEXT
 )`)
		.run();
	const modelCatalog = modelCatalogConfig([
		modelCatalogEntry("workers-ai/@cf/example/scripted"),
		modelCatalogEntry("azure-openai/gpt-5.6-terra"),
	]);
	await db
		.prepare(`INSERT OR REPLACE INTO policy_packs
 (id,slug,scope,target,status,version,published_at,published_by,definition)
 VALUES (?,?,?,?,?,?,?,?,?)`)
		.bind(
			"fixture-model-catalog",
			"model-catalog",
			"system",
			"shared",
			"active",
			1,
			"2026-01-01T00:00:00Z",
			"fixture-admin",
			JSON.stringify({ modelCatalog }),
		)
		.run();
});
