import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	readCatalogSearchIndexes,
	readDuplicateIndexes,
} from "./duplicate-index-report";
import {
	readApiBranchPreflight,
	readCmsDocsPreflight,
	readLeftoverTablePreflight,
} from "./legacy-cleanup-preflight-reports";

async function fixture() {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	const db = pg.db;
	await db.run(sql`INSERT INTO organizations (id, name, slug, descope_tenant_id)
		VALUES ('org-a', 'A', 'a', 'tenant-a'), ('org-b', 'B', 'b', 'tenant-b')`);
	await db.run(sql`INSERT INTO memory_facts (id, organization_id, content, fact_type, topic_key, archived_at)
		VALUES ('fact-1', 'org-a', 'proof', 'observation', 'fictional:orchard-memory-proof-20261018', NULL),
			('fact-2', 'org-a', 'proof', 'observation', 'fictional:orchard-memory-proof-20261018:2', '2026-11-01'),
			('fact-3', 'org-a', 'real', 'observation', 'fictional:orchard-memory-proof-2026101899', NULL)`);
	await db.run(sql`INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url, template_slug)
		VALUES ('site-1', 'org-a', 'old-site', 'Old', 'https://old.example.test', 'marketing')`);
	await db.run(sql`INSERT INTO tenant_bundles (id, slug, version, r2_prefix, main_module, etag, modules_json, source_revision, is_active, deployed_at)
		VALUES ('b1', 'old-site', 1, 'old-site/v1/', 'entry.mjs', 'e', '[]', NULL, false, '2026-10-01 00:00:00'),
			('b2', 'old-site', 2, 'old-site/v2/', 'entry.mjs', 'e', '["entry.mjs","chunks/BaseMarketing_a.mjs"]', '{}', true, '2026-11-20 00:00:00'),
			('b3', 'gone-site', 1, 'gone-site/v1/', 'entry.mjs', 'e', '[]', NULL, false, '2026-12-20 00:00:00')`);
	await db.run(sql`INSERT INTO docs_sites (id, org_slug, slug, title, description, canonical_url, source_provider, active_build_id)
		VALUES ('docs-1', 'a', 'docs-old', 'Docs', '', 'https://docs.example.test', 'github', 'build-1')`);
	await db.run(sql`INSERT INTO docs_builds (id, site_id, created_at)
		VALUES ('build-1', 'docs-1', '2026-08-24 00:00:00')`);
	return db;
}

const byCheck = (rows: Array<Record<string, unknown>>, prefix: string) =>
	rows.find((row) => String(row.check).startsWith(prefix));

describe("legacy clean-up preflight reports", () => {
	it("counts stored rows that reach older API branches", async () => {
		const db = await fixture();
		await db.run(sql`INSERT INTO projects (id, org_id, key, name, created_at, updated_at, metadata)
			VALUES ('p1', 'org-a', 'P', 'P', '2026-12-01', '2026-12-01', '{"recurringWork":[{"priority":"medium"},{"priority":"high"}]}')`);
		await db.run(sql`INSERT INTO apps (id, organization_id, name, slug, created_at, updated_at, metadata)
			VALUES ('app-1', 'org-a', 'App', 'app', '2026-12-01', '2026-12-01', '{"mcpConfig":{"authMode":"public","scopeSync":{"enabled":true,"strategy":"descope-api","lastError":null}}}')`);
		for (const [id, content] of [
			[
				"e1",
				"I couldn't finish this request. Nothing was produced. Please try again.",
			],
			[
				"e2",
				"The delegated tedi reported that the assignment failed. Latest evidence: a\nb",
			],
			[
				"e3",
				"I couldn't finish this request. This turn ended without a reply. Reason: x",
			],
			["e4", "Done."],
		])
			await db.run(sql`INSERT INTO kernel_runtime_events (id, organization_id, kind, conversation_id, payload, created_at)
				VALUES (${id}, 'org-a', 'message.completed', 'c', jsonb_build_object('content', ${content}::text), '2026-12-01')`);
		const { rows, complete } = await readApiBranchPreflight(db, {
			deadline: Date.now() + 60_000,
		});
		expect(rows.filter((row) => row.error)).toEqual([]);
		expect(complete).toBe(true);
		expect(byCheck(rows, "recurring Work")).toMatchObject({
			templates: 2,
			medium: 1,
			critical: 0,
		});
		expect(byCheck(rows, "app MCP")).toMatchObject({
			apps: 1,
			capabilities: 1,
			authMode: 0,
			scopeSyncEnabled: 0,
			scopeSyncNullError: 1,
		});
		expect(byCheck(rows, "Home replies")).toMatchObject({
			replies: 4,
			echoedFailure: 1,
			failedEvidence: 1,
			relayedFailure: 1,
			preflightFailure: 0,
		});
	});

	it("counts the leftover tables while they exist and reports them absent after the drop", async () => {
		const db = await fixture();
		const deadline = Date.now() + 60_000;
		await db.run(sql`INSERT INTO memory_facts (id, organization_id, content, fact_type, source, metadata)
			VALUES ('seen', 'org-a', 'x', 'pattern', 'consolidation://observation', '{"consolidation":{"evidence":{"sources":[{"id":"a"},{"id":"a"},{"id":"b"},{"id":1}]}}}'),
				('sum', 'org-b', 'x', 'pattern', 'consolidation://standing_summary', '{"consolidation":{"evidence":{"sources":[{"id":"c"}]}}}')`);
		await db.run(
			sql`DELETE FROM memory_fact_citations WHERE cited_fact_id = 'b'`,
		);
		const links = [
			{ organizationId: "org-a", observationLinks: 2, missing: 1 },
			{ organizationId: "org-b", summaryLinks: 1, missing: 0 },
		];
		// The migrated schema is past the drop.
		const after = await readLeftoverTablePreflight(db, { deadline });
		expect(after.complete).toBe(true);
		expect(byCheck(after.rows, "jobs")).toEqual({
			check: "jobs",
			exists: false,
		});
		expect(
			after.rows.filter(
				(row) => row.check === "citation links by organization",
			),
		).toMatchObject(links);
		expect(byCheck(after.rows, "memory facts, any")).toMatchObject({
			facts: 5,
			consolidationSource: 2,
		});
		expect(byCheck(after.rows, "stored citations")).toMatchObject({ rows: 2 });
		expect(byCheck(after.rows, "index on")).toMatchObject({
			exists: true,
			valid: true,
			ready: true,
		});

		await db.run(
			sql`CREATE TABLE memory_fact_citation_backfills (organization_id text PRIMARY KEY, done boolean NOT NULL)`,
		);
		await db.run(
			sql`INSERT INTO memory_fact_citation_backfills VALUES ('org-a', false)`,
		);
		await db.run(sql`CREATE TABLE jobs (type text, status text)`);
		await db.run(
			sql`INSERT INTO jobs VALUES ('import', 'pending'), ('mcp-eval', 'completed')`,
		);
		const before = await readLeftoverTablePreflight(db, { deadline });
		expect(before.complete).toBe(true);
		expect(byCheck(before.rows, "jobs")).toMatchObject({
			rows: 2,
			pending: 1,
			running: 0,
		});
		expect(
			before.rows.filter(
				(row) => row.check === "citation marker by organization",
			),
		).toMatchObject([
			{ organizationId: "org-a", marker: "false" },
			{ organizationId: "org-b", marker: "missing" },
		]);
	});

	// Each statement is checked-in SQL against the real Postgres schema; a
	// renamed column would otherwise surface only as read_failed in production.
	it("plans and counts every check on the migrated Postgres schema", async () => {
		const db = await fixture();
		const deadline = Date.now() + 20_000;
		const cmsDocs = await readCmsDocsPreflight(db, { deadline });
		expect(cmsDocs.rows.filter((row) => row.error)).toEqual([]);
		expect(cmsDocs.complete).toBe(true);
		expect(cmsDocs.rows).toMatchObject([
			{
				bundles: 3,
				active: 1,
				withoutSourceRevision: 2,
				activeWithoutSourceRevision: 0,
				slugsWithoutSourceRevision: 2,
				ofThoseWithoutASite: 1,
				activeBeforeHotThemeRemoval: 1,
			},
			{ sites: 1, activeBundleNamesRetiredStarter: 1, withoutActiveBundle: 0 },
			{ activeBuilds: 1, beforeEntryPath: 1, withoutBuildRow: 0 },
		]);
	});
});

it("names only indexes that another index fully covers", async () => {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	await pg.engine.exec(`
		CREATE TABLE twins (a text NOT NULL, b text, c int);
		CREATE UNIQUE INDEX twins_unique ON twins (a, b);
		CREATE INDEX twins_same ON twins (a, b);
		CREATE UNIQUE INDEX twins_unique_again ON twins (a, b);
		CREATE INDEX twins_order ON twins (b, a);
		CREATE INDEX twins_desc ON twins (a, b DESC);
		CREATE INDEX twins_partial ON twins (a, b) WHERE c > 0;
		CREATE INDEX twins_opclass ON twins (a text_pattern_ops, b);
		CREATE INDEX twins_include ON twins (a, b) INCLUDE (c);
		CREATE INDEX twins_lower ON twins (lower(a), b);`);
	const rows = await readDuplicateIndexes(pg.db);
	expect(
		rows
			.filter((row) => row.table === "public.twins")
			.map((row) => [row.index, row.keptIndex, row.keptUnique]),
	).toEqual([
		["twins_same", "twins_unique", true],
		["twins_same", "twins_unique_again", true],
	]);
	expect(rows.every((row) => row.server === "primary")).toBe(true);
	// A misspelled replacement would report a live index as missing.
	expect(
		(await readCatalogSearchIndexes(pg.db))
			.filter((row) => row.role === "replacement")
			.map((row) => [row.exists, row.valid]),
	).toEqual([
		[true, true],
		[true, true],
		[true, true],
	]);
});
