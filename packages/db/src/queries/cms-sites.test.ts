import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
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

function fixture(onPrepare?: (query: string) => void) {
	const sqlite = new DatabaseSync(":memory:");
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

describe("CMS sites on D1", () => {
	it("rotates cache revisions with an indexed lookup, without redundant or out-of-scope writes", async () => {
		let query = "";
		const { db, sqlite } = fixture((statement) => {
			query = statement;
		});
		await registerCmsSiteIfAbsent(db, {
			...firstSite,
			config: { seo: { title: "Retained" } },
		});
		const input = {
			siteId: firstSite.id,
			slug: firstSite.slug,
			restoreEpoch: 0,
			revision: "shared-change",
		};
		await rotateCmsSitePageCacheRevision(db, input);
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all()
			.map((row) => row.detail);
		expect(plan).toContainEqual(
			expect.stringMatching(/SEARCH cms_sites USING INDEX/),
		);

		await rotateCmsSitePageCacheRevision(db, input);
		const changedRows = sqlite.prepare("SELECT changes() AS count");
		expect(changedRows.get()).toEqual({ count: 0 });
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
			expect(changedRows.get(), JSON.stringify(other)).toEqual({ count: 0 });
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
		const { db, sqlite } = fixture();
		await registerCmsSiteIfAbsent(db, {
			...firstSite,
			customDomain: "example.com",
		});
		sqlite.exec(`INSERT INTO cms_domain_claims VALUES
			('primary-one','org-one','site-one','example.com','primary','proof','provider-primary','active','2099-01-01','2026-01-01','2026-01-01'),
			('alias-one','org-one','site-one','www.example.com','www_alias','proof','provider-one','pending','2099-01-01','2026-01-01','2026-01-01')`);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
		sqlite.exec(
			"UPDATE cms_domain_claims SET status='active' WHERE id='alias-one'",
		);
		expect((await getCmsSiteByActiveWwwAlias(db, "WWW.EXAMPLE.COM"))?.id).toBe(
			"site-one",
		);
		sqlite.exec(
			"UPDATE cms_sites SET custom_domain='new.example.com' WHERE id='site-one'",
		);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
		sqlite.exec(
			"UPDATE cms_sites SET custom_domain='example.com', status='paused' WHERE id='site-one'",
		);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
		sqlite.exec("UPDATE cms_sites SET status='active' WHERE id='site-one'");
		sqlite.exec(
			"UPDATE cms_domain_claims SET provider_hostname_id=NULL WHERE id='alias-one'",
		);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
		sqlite.exec(
			"UPDATE cms_domain_claims SET provider_hostname_id='provider-one', organization_id='org-two' WHERE id='alias-one'",
		);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
		sqlite.exec(`
			UPDATE cms_domain_claims SET organization_id='org-one' WHERE id='alias-one';
			UPDATE cms_domain_claims SET status='removing' WHERE id='primary-one';
		`);
		expect(await getCmsSiteByActiveWwwAlias(db, "www.example.com")).toBeNull();
	});
	it("enforces each organization's quota and rejects a taken slug even with capacity", async () => {
		const { db } = fixture();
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
		const { db, sqlite } = fixture();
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
		sqlite.exec(`INSERT INTO cms_restore_fences (site_id, slug, generation, capture_id)
			VALUES ('site-one', 'first', 'generation', 'capture')`);
		expect(await activateCmsSiteAfterMedia(db, identity)).toBeNull();
		sqlite.exec(`
			DELETE FROM cms_restore_fences WHERE site_id = 'site-one';
			INSERT INTO cms_deprovision_operations (id, organization_id, slug)
				VALUES ('site-one', 'org-one', 'first');
		`);
		expect(await activateCmsSiteAfterMedia(db, identity)).toBeNull();
		sqlite.exec("DELETE FROM cms_deprovision_operations WHERE id = 'site-one'");
		expect(await activateCmsSiteAfterMedia(db, identity)).toMatchObject({
			id: firstSite.id,
			status: "active",
			config,
		});
		expect(await activateCmsSiteAfterMedia(db, identity)).toBeNull();
	});

	it("keeps the original site on a cross-organization slug conflict and resolves its updated domain", async () => {
		const { db } = fixture();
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
		const { db, sqlite } = fixture();
		for (const site of [firstSite, secondSite, thirdSite]) {
			await registerCmsSiteIfAbsent(db, site);
		}
		sqlite.exec(`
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
			sqlite
				.prepare("SELECT id, organization_id AS org FROM cms_sites ORDER BY id")
				.all(),
		).toEqual([
			{ id: "site-one", org: "org-two" },
			{ id: "site-three", org: "org-one" },
			{ id: "site-two", org: "org-one" },
		]);
		expect(
			sqlite
				.prepare(
					"SELECT id, organization_id AS org FROM cms_domain_claims ORDER BY id",
				)
				.all(),
		).toEqual([
			{ id: "claim-one", org: "org-two" },
			{ id: "claim-two", org: "org-one" },
		]);
	});
});
