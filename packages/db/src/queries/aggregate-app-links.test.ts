import { coreTable } from "../core-store/client";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import type { PostgresTestEngine } from "../test/test-postgres";
import { appCatalog } from "../schema/catalog";
import { deleteApp } from "./app-records";
import { installFromCatalog } from "./catalog/install";

const ACME_ORG = "10000000-0000-4000-8000-000000000001";
const SAMPLE_ORG = "10000000-0000-4000-8000-000000000002";
const PLATFORM_ORG = "10000000-0000-4000-8000-000000000003";

async function realDb() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	for (const id of [ACME_ORG, SAMPLE_ORG, PLATFORM_ORG])
		await fixture.engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)",
			[id],
		);
	return fixture;
}

async function insertApp(
	engine: PostgresTestEngine,
	row: {
		id: string;
		organizationId: string;
		slug: string;
		catalogAppId?: string | null;
		sourceAppId?: string | null;
		metadata?: unknown;
	},
) {
	await engine.query(
		"INSERT INTO apps (id, organization_id, name, slug, catalog_app_id, source_app_id, metadata) VALUES ($1, $2, $3, $3, $4, $5, $6::jsonb)",
		[
			row.id,
			row.organizationId,
			row.slug,
			row.catalogAppId ?? null,
			row.sourceAppId ?? null,
			row.metadata === undefined ? null : JSON.stringify(row.metadata),
		],
	);
}

async function metadataOf(engine: PostgresTestEngine, id: string) {
	const {
		rows: [row],
	} = await engine.query<{
		metadata: { mcpConfig: { aggregateApps: unknown[] } } | null;
	}>("SELECT metadata FROM apps WHERE id = $1", [id]);
	return row?.metadata ?? null;
}

describe("installFromCatalog", () => {
	it("links the proxy to its base app by id and slug", async () => {
		const { db, engine } = await realDb();
		const catalogApp: typeof appCatalog.$inferInsert = {
			id: "catalog-mail",
			name: "Sample Mail",
			slug: "sample-mail",
			connectorType: "MCP",
			lastSyncedAt: "2026-01-01T00:00:00.000Z",
		};
		await db.insert(coreTable(db, appCatalog)).values(catalogApp);
		await insertApp(engine, {
			id: "20000000-0000-4000-8000-000000000001",
			organizationId: PLATFORM_ORG,
			slug: "sample-mail",
			catalogAppId: "catalog-mail",
		});

		const result = await installFromCatalog(db, {
			catalogAppId: "catalog-mail",
			organizationId: ACME_ORG,
			slug: "acme-sample-mail",
		});

		expect(result.app?.id).toBeTruthy();
		expect(
			(await metadataOf(engine, result.app!.id))?.mcpConfig.aggregateApps,
		).toEqual([
			{ appId: "20000000-0000-4000-8000-000000000001", slug: "sample-mail" },
		]);
	});
});

describe("deleteApp", () => {
	it("scrubs links to the deleted app from its organization only", async () => {
		const { db, engine } = await realDb();
		const deleted = "30000000-0000-4000-8000-000000000001";
		const keep = "30000000-0000-4000-8000-000000000002";
		await insertApp(engine, {
			id: deleted,
			organizationId: ACME_ORG,
			slug: "acme-crm",
		});
		await insertApp(engine, {
			id: keep,
			organizationId: ACME_ORG,
			slug: "acme-docs",
		});
		await insertApp(engine, {
			id: "acme-gateway",
			organizationId: ACME_ORG,
			slug: "acme-gateway",
			metadata: {
				widgetConfig: { untouched: true },
				mcpConfig: {
					codeMode: true,
					aggregateApps: [
						// id link under a former slug
						{ appId: deleted, slug: "acme-crm-old", prefix: "crm" },
						{ appId: keep, slug: "acme-docs", prefix: "docs" },
						// old slug-only link
						{ slug: "acme-crm" },
						// another app that happens to carry the slug text
						{ appId: keep, slug: "acme-crm" },
					],
					inactiveAggregateApps: [{ appId: deleted, slug: "acme-crm" }],
				},
			},
		});
		await insertApp(engine, {
			id: "acme-proxy",
			organizationId: ACME_ORG,
			slug: "acme-proxy",
			metadata: {
				mcpConfig: { aggregateApps: [{ appId: keep, slug: "acme-docs" }] },
			},
		});
		const foreignMetadata = {
			mcpConfig: { aggregateApps: [{ appId: deleted, slug: "acme-crm" }] },
		};
		await insertApp(engine, {
			id: "sample-gateway",
			organizationId: SAMPLE_ORG,
			slug: "sample-gateway",
			metadata: foreignMetadata,
		});

		expect(await deleteApp(db, deleted)).toBe(true);

		expect(await metadataOf(engine, deleted)).toBeNull();
		expect(
			(await engine.query("SELECT id FROM apps WHERE id = $1", [deleted])).rows,
		).toEqual([]);
		expect(await metadataOf(engine, "acme-gateway")).toEqual({
			widgetConfig: { untouched: true },
			mcpConfig: {
				codeMode: true,
				aggregateApps: [
					{ appId: keep, slug: "acme-docs", prefix: "docs" },
					{ appId: keep, slug: "acme-crm" },
				],
				inactiveAggregateApps: [],
			},
		});
		expect(await metadataOf(engine, "acme-proxy")).toEqual({
			mcpConfig: { aggregateApps: [{ appId: keep, slug: "acme-docs" }] },
		});
		expect(await metadataOf(engine, "sample-gateway")).toEqual(foreignMetadata);
	});
});
