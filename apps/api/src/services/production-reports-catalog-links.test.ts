import { expect, it } from "vite-plus/test";
import { migratedCoreFixture, seedUnchecked } from "../../test/core-postgres";
import type { BaseContext } from "../rpc/context";
import { runCatalogLinkHealth } from "./production-reports-catalog-links";

const ORG = "00000000-0000-4000-8000-000000000001";

it("counts broken links and new linked apps for both stored time formats", async () => {
	const { db, engine } = await migratedCoreFixture();
	await seedUnchecked(
		engine,
		`INSERT INTO catalog.app_catalog (id, name, slug, connector_type, status, last_synced_at) VALUES
			('entry', 'entry', 'entry', 'MCP', 'ENABLED', '2026-12-01'),
			('hidden', 'hidden', NULL, 'MCP', 'DISABLED', '2026-12-01');
		INSERT INTO apps (id, organization_id, name, slug, catalog_app_id, created_at, updated_at) VALUES
			('good', '${ORG}', 'good', 'good', 'entry', '2026-12-01', '2026-12-01'),
			('broken', '${ORG}', 'broken', 'broken', 'gone', '2026-12-27T01:00:00Z', '2026-12-27'),
			('late', '${ORG}', 'late', 'late', 'entry', '2026-12-27 00:00:01', '2026-12-27'),
			('unlinked', '${ORG}', 'unlinked', 'unlinked', NULL, '2026-12-28T01:00:00Z', '2026-12-28')`,
	);
	const { rows } = await runCatalogLinkHealth({
		context: { db } as unknown as BaseContext,
		organizationId: ORG,
		deadline: Date.now() + 30_000,
		now: new Date(),
	});
	expect(rows).toEqual([
		{
			brokenLinks: 1,
			linkedApps: 3,
			linkedAppsCreatedSince: 2,
			disabledEntriesWithoutSlug: 1,
		},
	]);
});
