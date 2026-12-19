import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	activateCmsSiteAfterMedia,
	getCmsSiteByHostname,
	getCmsSiteByActiveWwwAlias,
	getCmsSiteBySlug,
	listCmsSitesByOrganization,
	moveCmsSiteToOrganization,
	registerCmsSiteIfAbsent,
	registerCmsSiteWithinQuota,
	updateCmsSiteDomain,
} from "./cms-sites/records";
import { rotateCmsSitePageCacheRevision } from "./cms-sites/cache-revision";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-one', 'One', 'org-one'), ('org-two', 'Two', 'org-two')",
	);
	return { db, engine };
}

function d1Fixture(onPrepare: (query: string) => void) {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(`
		CREATE TABLE cms_sites (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			slug TEXT NOT NULL UNIQUE,
			name TEXT NOT NULL,
			description TEXT,
			status TEXT NOT NULL DEFAULT 'active',
			restore_epoch INTEGER NOT NULL DEFAULT 0,
			canonical_url TEXT NOT NULL,
			custom_domain TEXT UNIQUE,
			public_path_prefix TEXT,
			template_slug TEXT NOT NULL DEFAULT 'tedix',
			config TEXT,
			mcp_app_id TEXT,
			authoring_app_id TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE TABLE cms_domain_claims (
			id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, site_id TEXT NOT NULL,
			hostname TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'primary',
			verification_token TEXT NOT NULL, provider_hostname_id TEXT,
			status TEXT NOT NULL, expires_at TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE TABLE cms_restore_fences (
			site_id TEXT PRIMARY KEY, slug TEXT NOT NULL,
			generation TEXT NOT NULL, capture_id TEXT NOT NULL
		);
		CREATE TABLE cms_deprovision_operations (
			id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, slug TEXT NOT NULL
		);
	`);
	return {
		db: createDbClient(createD1Facade(sqlite, { onPrepare })),
		sqlite,
	};
}

function siteFixture(id: string, slug: string) {
	return {
		id,
		slug,
		organizationId: "org-one",
		name: slug,
		canonicalUrl: `https://${slug}.cms.tedix.dev`,
	};
}

const firstSite = siteFixture("site-one", "first");
const secondSite = siteFixture("site-two", "second");
const thirdSite = siteFixture("site-three", "third");

describe("CMS sites", () => {
	// Asserts the SQLite query plan of the D1 statement.
	it("rotates cache revisions with an indexed D1 lookup", async () => {
		let query = "";
		const { db, sqlite } = d1Fixture((statement) => {
			query = statement;
		});
		await registerCmsSiteIfAbsent(db, firstSite);
		await rotateCmsSitePageCacheRevision(db, {
			siteId: firstSite.id,
			slug: firstSite.slug,
			restoreEpoch: 0,
			revision: "shared-change",
		});
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all()
			.map((row) => row.detail);
		expect(plan).toContainEqual(
			expect.stringMatching(/SEARCH cms_sites USING INDEX/),
		);
	});
	it("rotates cache revisions without redundant or out-of-scope writes", async () => {
		const { db, engine } = await fixture();
		await registerCmsSiteIfAbsent(db, {
			...firstSite,
			config: { seo: { title: "Retained" } },
		});
		await registerCmsSiteIfAbsent(db, secondSite);
		const input = {
			siteId: firstSite.id,
			slug: firstSite.slug,
			restoreEpoch: 0,
			revision: "shared-change",
		};
		await rotateCmsSitePageCacheRevision(db, input);
		// xmin changes whenever a row is rewritten, even to identical values.
		const versions = async () =>
			(
				await engine.query(
					"SELECT id, xmin::text AS version FROM cms_sites ORDER BY id",
				)
			).rows;
		const before = await versions();

		await rotateCmsSitePageCacheRevision(db, input);
		expect(await versions()).toEqual(before);
		for (const other of [
			{ siteId: secondSite.id },
			{ slug: secondSite.slug },
			{ restoreEpoch: 1 },
		]) {
			await rotateCmsSitePageCacheRevision(db, {
				...input,
				...other,
				revision: "wrong",
			});
			expect(await versions(), JSON.stringify(other)).toEqual(before);
		}

		await rotateCmsSitePageCacheRevision(db, {
			...input,
			revision: "entry-change",
			entryBucket: 7,
		});
		expect((await getCmsSiteBySlug(db, firstSite.slug))?.config).toEqual({
			seo: { title: "Retained" },
			pageCacheRevision: "entry-change",
			pageCacheSharedRevision: "shared-change",
			pageCacheEntryRevisions: { "7": "entry-change" },
		});
	});
	it("resolves a provider-bound www alias only while its owner retains the apex", async () => {
		const { db, engine } = await fixture();
		await registerCmsSiteIfAbsent(db, {
			...firstSite,
			customDomain: "example.com",
		});
		await engine.exec(`INSERT INTO cms_domain_claims (id, organization_id, site_id, hostname, kind, verification_token, provider_hostname_id, status, expires_at, created_at, updated_at) VALUES
			('primary-one','org-one','site-one','example.com','primary','proof','provider-primary','active','2099-01-01','2026-01-01','2026-01-01'),
			('alias-one','org-one','site-one','www.example.com','www_alias','proof','provider-one','pending','2099-01-01','2026-01-01','2026-01-01')`);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
		await engine.exec(
			"UPDATE cms_domain_claims SET status='active' WHERE id='alias-one'",
		);
		expect((await getCmsSiteByActiveWwwAlias(db, "WWW.EXAMPLE.COM"))?.id).toBe(
			"site-one",
		);
		await engine.exec(
			"UPDATE cms_sites SET custom_domain='new.example.com' WHERE id='site-one'",
		);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
		await engine.exec(
			"UPDATE cms_sites SET custom_domain='example.com', status='paused' WHERE id='site-one'",
		);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
		await engine.exec(
			"UPDATE cms_sites SET status='active' WHERE id='site-one'",
		);
		await engine.exec(
			"UPDATE cms_domain_claims SET provider_hostname_id=NULL WHERE id='alias-one'",
		);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
		await engine.exec(
			"UPDATE cms_domain_claims SET provider_hostname_id='provider-one', organization_id='org-two' WHERE id='alias-one'",
		);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
		await engine.exec(`
			UPDATE cms_domain_claims SET organization_id='org-one' WHERE id='alias-one';
			UPDATE cms_domain_claims SET status='removing' WHERE id='primary-one';
		`);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
	});
	it("enforces each organization's quota and rejects a taken slug even with capacity", async () => {
		const { db } = await fixture();
		await registerCmsSiteWithinQuota(db, firstSite, 1);
		expect(await registerCmsSiteWithinQuota(db, secondSite, 1)).toBeNull();
		expect(
			await registerCmsSiteWithinQuota(
				db,
				{ ...secondSite, slug: firstSite.slug },
				2,
			),
		).toBeNull();
		expect(
			await registerCmsSiteWithinQuota(
				db,
				{ ...thirdSite, organizationId: "org-two" },
				1,
			),
		).toMatchObject({ id: thirdSite.id, organizationId: "org-two" });
		expect(
			(await listCmsSitesByOrganization(db, "org-one")).map((site) => site.id),
		).toEqual([firstSite.id]);
	});

	it("activates only the exact provisioned site if no fence or teardown receipt exists", async () => {
		const { db, engine } = await fixture();
		const config = { blog: { defaultLocale: "en" } };
		await registerCmsSiteWithinQuota(
			db,
			{ ...firstSite, status: "provisioning", config },
			1,
		);
		const identity = { siteId: firstSite.id, slug: firstSite.slug };
		expect(
			await activateCmsSiteAfterMedia(db, { ...identity, slug: "wrong" }),
		).toBeNull();
		await engine.exec(`INSERT INTO cms_restore_fences (site_id, slug, generation, capture_id)
			VALUES ('site-one', 'first', 'generation', 'capture')`);
		expect(await activateCmsSiteAfterMedia(db, identity)).toBeNull();
		await engine.exec(`
			DELETE FROM cms_restore_fences WHERE site_id = 'site-one';
			INSERT INTO cms_deprovision_operations (id, organization_id, slug)
				VALUES ('site-one', 'org-one', 'first');
		`);
		expect(await activateCmsSiteAfterMedia(db, identity)).toBeNull();
		await engine.exec(
			"DELETE FROM cms_deprovision_operations WHERE id = 'site-one'",
		);
		expect(await activateCmsSiteAfterMedia(db, identity)).toMatchObject({
			id: firstSite.id,
			status: "active",
			config,
		});
		expect(await activateCmsSiteAfterMedia(db, identity)).toBeNull();
	});

	it("keeps the original site on a cross-organization slug conflict and resolves its updated domain", async () => {
		const { db } = await fixture();
		await registerCmsSiteIfAbsent(db, firstSite);
		expect(
			await registerCmsSiteIfAbsent(db, {
				...secondSite,
				slug: firstSite.slug,
				organizationId: "org-two",
			}),
		).toBeNull();
		expect(await getCmsSiteByHostname(db, "first.cms.tedix.dev")).toMatchObject(
			{
				id: firstSite.id,
				organizationId: firstSite.organizationId,
			},
		);
		await updateCmsSiteDomain(db, {
			id: firstSite.id,
			organizationId: firstSite.organizationId,
			customDomain: "first.example",
			canonicalUrl: "https://first.example",
		});
		expect((await getCmsSiteByHostname(db, "first.example"))?.id).toBe(
			firstSite.id,
		);
	});

	it("moves an active site and its domain claims, and refuses a fenced or deprovisioning one", async () => {
		const { db, engine } = await fixture();
		for (const site of [firstSite, secondSite, thirdSite]) {
			await registerCmsSiteIfAbsent(db, site);
		}
		await engine.exec(`
			INSERT INTO cms_domain_claims (id, organization_id, site_id, hostname, verification_token, status, expires_at, created_at, updated_at) VALUES
				('claim-one', 'org-one', 'site-one', 'first.example', 't', 'active', 'x', 'x', 'x'),
				('claim-two', 'org-one', 'site-two', 'second.example', 't', 'active', 'x', 'x', 'x');
			INSERT INTO cms_restore_fences (site_id, slug, generation, capture_id) VALUES ('site-two', 'second', 'g', 'c');
			INSERT INTO cms_deprovision_operations (id, organization_id, slug) VALUES ('site-three', 'org-one', 'third');
		`);
		const move = (id: string, fromOrganizationId = "org-one") =>
			moveCmsSiteToOrganization(db, {
				id,
				fromOrganizationId,
				toOrganizationId: "org-two",
			});
		expect(await move("site-one", "org-other")).toBe(false);
		expect(await move("site-two")).toBe(false);
		expect(await move("site-three")).toBe(false);
		expect(await move("site-one")).toBe(true);
		expect(
			(
				await engine.query(
					"SELECT id, organization_id AS org FROM cms_sites ORDER BY id",
				)
			).rows,
		).toEqual([
			{ id: "site-one", org: "org-two" },
			{ id: "site-three", org: "org-one" },
			{ id: "site-two", org: "org-one" },
		]);
		expect(
			(
				await engine.query(
					"SELECT id, organization_id AS org FROM cms_domain_claims ORDER BY id",
				)
			).rows,
		).toEqual([
			{ id: "claim-one", org: "org-two" },
			{ id: "claim-two", org: "org-one" },
		]);
	});
});
