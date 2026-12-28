import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	readCatalogSearchIndexes,
	readDuplicateIndexes,
} from "./duplicate-index-report";
import {
	readCmsDocsPreflight,
	readIdentityPreflight,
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
	await db.run(
		sql`INSERT INTO users (id, email) VALUES ('user-1', 'owner@example.test')`,
	);
	await db.run(sql`INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email, last_active_at)
		VALUES ('member', 'org-a', 'user-1', 'mapped', 'owner@example.test', NULL),
			('eligible', 'org-a', NULL, 'subject-1', 'invited@example.test', NULL),
			('used', 'org-a', NULL, 'subject-2', 'used@example.test', '2026-11-01')`);
	await db.run(sql`INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email, role, kind, custom_permissions)
		VALUES ('settings-only', 'org-b', 'user-1', 'subject-3', 'settings@example.test', 'member', 'human', '["settings:manage","os:read"]'),
			('settings-text', 'org-b', NULL, 'subject-7', 'text@example.test', 'viewer', 'tedi', '"[\\"settings:manage\\"]"'),
			('no-settings', 'org-b', NULL, 'subject-8', 'plain@example.test', 'member', 'tedi', '["os:run"]'),
			('settings-admin', 'org-b', NULL, 'subject-4', 'admin@example.test', 'admin', 'tedi', '["settings:manage"]')`);
	await db.run(sql`INSERT INTO tedis (id, organization_id, name, slug, descope_user_id, retired_at)
		VALUES ('tedi-1', 'org-a', 'One', 'one', 'subject-5', NULL), ('tedi-2', 'org-a', 'Two', 'two', 'subject-6', '2026-11-01')`);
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
		const reports = {
			identity: await readIdentityPreflight(db, { deadline }),
			cmsDocs: await readCmsDocsPreflight(db, { deadline }),
		};
		for (const report of Object.values(reports)) {
			expect(report.rows.filter((row) => row.error)).toEqual([]);
			expect(report.complete).toBe(true);
		}

		const { identity, cmsDocs } = reports;
		expect(byCheck(identity.rows, "active human members")).toMatchObject({
			withoutCanonicalUser: 2,
			eligible: 1,
		});
		expect(
			identity.rows.filter((row) =>
				String(row.check).startsWith("active members by kind"),
			),
		).toMatchObject([
			{ kind: "human", members: 4, withoutUserId: 2, linkableByIdentity: 0 },
			{ kind: "tedi", members: 3, userIdWithoutActiveIdentity: 0 },
		]);
		expect(
			identity.rows.filter((row) =>
				String(row.check).startsWith("memberships without"),
			),
		).toMatchObject([
			{ outcome: "return to invited", role: "member", rows: 1 },
			{ outcome: "unresolved", kind: "human", role: "member", rows: 1 },
			{ outcome: "unresolved", kind: "tedi" },
			{ outcome: "unresolved", kind: "tedi" },
			{ outcome: "unresolved", kind: "tedi" },
		]);
		expect(byCheck(identity.rows, "inviters")).toMatchObject({
			inviter: "none",
			rows: 7,
		});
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
