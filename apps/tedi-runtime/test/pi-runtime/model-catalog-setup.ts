import { env } from "cloudflare:workers";
import { beforeAll } from "vite-plus/test";
import { policyPacks } from "@tedix/db/schema-pg/tables/organizations";
import { workerCorePostgres } from "@tedix/db/test/worker-postgres";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";

export const coreSql = workerCorePostgres(
	(env as unknown as { CORE_DATABASE_URL: string }).CORE_DATABASE_URL,
);

// Isolated Worker fixtures use scripted adapters, but exercise the real
// publication reader when configuring native facets. No deployed model roster.
beforeAll(async () => {
	// The files of one run share a database.
	await coreSql.reset();
	await coreSql.seed.insert(policyPacks).values({
		id: "fixture-model-catalog",
		name: "Fixture model catalog",
		slug: "model-catalog",
		scope: "system",
		target: "shared",
		status: "active",
		version: 1,
		publishedAt: "2026-01-01T00:00:00Z",
		publishedBy: "fixture-admin",
		definition: {
			modelCatalog: modelCatalogConfig([
				modelCatalogEntry("workers-ai/@cf/example/scripted"),
				modelCatalogEntry("azure-openai/gpt-5.6-terra"),
			]),
		},
	});
});
