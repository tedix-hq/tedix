import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import {
	CmsDeprovisionReservationConflictError,
	completeCmsDeprovisionOperation,
	getCmsDeprovisionOperation,
	getCmsDeprovisionOperationForOrganization,
	getLatestSucceededCmsDeprovisionBySlug,
	reserveCmsDeprovisionOperation,
	updateCmsDeprovisionOperation,
} from "./cms-deprovision-operations";
import {
	closeCmsRestoreFence,
	releaseCmsRestoreFence,
} from "./cms-restore-fences/fences";
import {
	enterCmsRestorePermit,
	leaveCmsRestorePermit,
} from "./cms-restore-fences/permits";
import {
	pauseCmsSiteUnlessRestoring,
	restoreCmsSiteUnlessDeprovisioning,
} from "./cms-sites/records";

const site = {
	siteId: "site-1",
	organizationId: "org-1",
	slug: "example",
	authoringAppId: "app-1",
};
const lifecycle = {
	id: site.siteId,
	organizationId: site.organizationId,
	authoringAppId: site.authoringAppId,
};
const fence = {
	siteId: site.siteId,
	slug: site.slug,
	generation: "generation-1",
	captureId: "capture-1",
};
const permit = {
	siteId: site.siteId,
	slug: site.slug,
	restoreEpoch: 0,
	kind: "outer" as const,
};

function fixture(status: "active" | "paused" | "provisioning" = "paused") {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
		CREATE TABLE cms_deprovision_operations (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			slug TEXT NOT NULL,
			authoring_app_id TEXT,
			status TEXT NOT NULL DEFAULT 'queued',
			stage TEXT NOT NULL DEFAULT 'queued',
			deleted TEXT NOT NULL DEFAULT '[]',
			errors TEXT NOT NULL DEFAULT '[]',
			created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP),
			updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
		);
		CREATE TABLE cms_sites (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			slug TEXT NOT NULL,
			authoring_app_id TEXT,
			status TEXT NOT NULL,
			restore_epoch INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE cms_restore_fences (
			site_id TEXT PRIMARY KEY,
			slug TEXT NOT NULL,
			generation TEXT NOT NULL,
			capture_id TEXT NOT NULL,
			restore_epoch INTEGER,
			closed_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
		);
		CREATE TABLE cms_restore_permits (
			id TEXT PRIMARY KEY,
			site_id TEXT NOT NULL,
			slug TEXT NOT NULL,
			restore_epoch INTEGER NOT NULL DEFAULT 0,
			kind TEXT NOT NULL,
			entered_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
		);
		CREATE TABLE cms_capture_cron_pauses (
			site_id TEXT PRIMARY KEY,
			slug TEXT NOT NULL,
			capture_id TEXT NOT NULL,
			expires_at_unix INTEGER NOT NULL,
			drained_at_unix INTEGER
		);
		CREATE TABLE apps (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			visibility TEXT NOT NULL
		);
	`);
	sqlite
		.prepare(
			`INSERT INTO cms_sites (id, organization_id, slug, authoring_app_id, status, updated_at)
		 VALUES (?, ?, ?, ?, ?, '2026-01-01')`,
		)
		.run(
			site.siteId,
			site.organizationId,
			site.slug,
			site.authoringAppId,
			status,
		);
	sqlite
		.prepare(
			"INSERT INTO apps (id, organization_id, visibility) VALUES (?, ?, ?)",
		)
		.run(
			site.authoringAppId,
			site.organizationId,
			status === "active" ? "private" : "disabled",
		);
	return {
		db: createDbQueryClient(createD1Facade(sqlite)),
		sqlite,
		siteState: () =>
			sqlite
				.prepare(
					`SELECT cms_sites.status, apps.visibility
				 FROM cms_sites LEFT JOIN apps ON apps.id = ?
				 WHERE cms_sites.id = ?`,
				)
				.get(site.authoringAppId, site.siteId),
	};
}

describe("CMS deprovision operation ledger", () => {
	it("serializes archive against a restore close and keeps the authoring app paired", async () => {
		const { db, siteState } = fixture("active");
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		expect(await pauseCmsSiteUnlessRestoring(db, lifecycle)).toBe(false);
		expect(siteState()).toEqual({ status: "active", visibility: "private" });

		await releaseCmsRestoreFence(db, fence);
		expect(await pauseCmsSiteUnlessRestoring(db, lifecycle)).toBe(true);
		expect(await closeCmsRestoreFence(db, fence)).toBe(false);
		expect(siteState()).toEqual({ status: "paused", visibility: "disabled" });
	});

	it("refuses unarchive under a closed restore fence without enabling its app", async () => {
		const { db, sqlite, siteState } = fixture("active");
		sqlite.exec("UPDATE apps SET visibility = 'disabled' WHERE id = 'app-1'");
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(false);
		expect(siteState()).toEqual({ status: "active", visibility: "disabled" });
	});

	it("does not pause a site with a mismatched owner or stale authoring app", async () => {
		const { db, sqlite, siteState } = fixture("active");
		expect(
			await pauseCmsSiteUnlessRestoring(db, {
				...lifecycle,
				organizationId: "org-2",
			}),
		).toBe(false);
		expect(siteState()).toEqual({ status: "active", visibility: "private" });

		sqlite.exec(
			"UPDATE cms_sites SET authoring_app_id = NULL WHERE id = 'site-1'",
		);
		expect(await pauseCmsSiteUnlessRestoring(db, lifecycle)).toBe(false);
		expect(siteState()).toEqual({ status: "active", visibility: "private" });
	});

	it("refuses reservation under a closed restore fence without leaving a receipt", async () => {
		const { db } = fixture("active");
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		await expect(
			reserveCmsDeprovisionOperation(db, site),
		).rejects.toMatchObject({
			reason: "restore_fenced",
		});
		expect(await getCmsDeprovisionOperation(db, site.siteId)).toBeNull();

		await releaseCmsRestoreFence(db, fence);
		expect(await reserveCmsDeprovisionOperation(db, site)).toMatchObject({
			status: "queued",
			stage: "queued",
		});
	});

	it("lets existing restores leave but blocks new restore admission while cleanup is queued or failed", async () => {
		const { db } = fixture("active");
		const inFlight = { ...permit, permitId: "in-flight" };
		expect(await enterCmsRestorePermit(db, inFlight)).toBe(true);
		await reserveCmsDeprovisionOperation(db, site);
		expect(
			await enterCmsRestorePermit(db, { ...permit, permitId: "too-late" }),
		).toBe(false);
		expect(await closeCmsRestoreFence(db, fence)).toBe(false);
		expect(await leaveCmsRestorePermit(db, inFlight)).toBe(true);

		await updateCmsDeprovisionOperation(db, {
			...site,
			status: "failed",
			stage: "Cleanup needs attention",
			errors: ["provider unavailable"],
		});
		expect(await reserveCmsDeprovisionOperation(db, site)).toMatchObject({
			status: "failed",
			stage: "Cleanup needs attention",
			errors: ["provider unavailable"],
		});
		expect(
			await enterCmsRestorePermit(db, { ...permit, permitId: "retry" }),
		).toBe(false);
		expect(await closeCmsRestoreFence(db, fence)).toBe(false);
	});

	it("rejects mismatched reservation identity before a receipt exists", async () => {
		const { db } = fixture();
		for (const mismatch of [
			{ ...site, organizationId: "org-2" },
			{ ...site, slug: "wrong" },
			{ ...site, authoringAppId: null },
		]) {
			await expect(
				reserveCmsDeprovisionOperation(db, mismatch),
			).rejects.toBeInstanceOf(CmsDeprovisionReservationConflictError);
			expect(await getCmsDeprovisionOperation(db, site.siteId)).toBeNull();
		}
	});

	it("keeps a site and its app paused after cleanup is reserved", async () => {
		const { db, sqlite, siteState } = fixture();
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(true);
		expect(siteState()).toEqual({ status: "active", visibility: "private" });

		sqlite.exec(`
			UPDATE cms_sites SET status = 'paused' WHERE id = 'site-1';
			UPDATE apps SET visibility = 'disabled' WHERE id = 'app-1';
		`);
		await reserveCmsDeprovisionOperation(db, site);
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(false);
		expect(siteState()).toEqual({ status: "paused", visibility: "disabled" });
	});

	it("does not unarchive a site whose authoring app belongs to another organization or is gone", async () => {
		const { db, sqlite, siteState } = fixture();
		sqlite.exec("UPDATE apps SET organization_id = 'org-2' WHERE id = 'app-1'");
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(false);
		expect(siteState()).toEqual({ status: "paused", visibility: "disabled" });

		sqlite.exec("DELETE FROM apps WHERE id = 'app-1'");
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(false);
		expect(siteState()).toEqual({ status: "paused", visibility: null });
	});

	it("never restores a site still provisioning", async () => {
		const { db, siteState } = fixture("provisioning");
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(false);
		expect(siteState()).toEqual({
			status: "provisioning",
			visibility: "disabled",
		});
	});

	it("removes only the reserved site and its permits, keeping a tenant-scoped success receipt", async () => {
		const { db, sqlite } = fixture();
		sqlite.exec(`
			INSERT INTO cms_sites (id, organization_id, slug, status, updated_at)
			VALUES ('site-2', 'org-2', 'other', 'active', '2026-01-01');
			INSERT INTO cms_restore_permits (id, site_id, slug, kind)
			VALUES ('leftover', 'site-1', 'example', 'scheduled');
		`);
		await reserveCmsDeprovisionOperation(db, site);
		expect(
			await enterCmsRestorePermit(db, {
				...permit,
				siteId: "site-2",
				slug: "other",
				permitId: "other",
			}),
		).toBe(true);
		await completeCmsDeprovisionOperation(db, {
			...site,
			deleted: ["durable_object", "site"],
		});
		expect(sqlite.prepare("SELECT id FROM cms_sites").all()).toEqual([
			{ id: "site-2" },
		]);
		expect(sqlite.prepare("SELECT id FROM cms_restore_permits").all()).toEqual([
			{ id: "other" },
		]);

		const otherTenant = { ...site, organizationId: "org-2" };
		expect(
			await getCmsDeprovisionOperationForOrganization(db, otherTenant),
		).toBeNull();
		expect(
			await updateCmsDeprovisionOperation(db, {
				...otherTenant,
				status: "failed",
				stage: "failed",
			}),
		).toBeNull();
		await expect(
			reserveCmsDeprovisionOperation(db, { ...site, slug: "wrong" }),
		).rejects.toMatchObject({ reason: "site_identity_mismatch" });
		expect(await reserveCmsDeprovisionOperation(db, site)).toMatchObject({
			id: site.siteId,
			status: "succeeded",
			stage: "Complete",
			deleted: ["durable_object", "site"],
		});
	});

	it("finds the newest finished deprovision only after the slug is no longer held", async () => {
		const { db, sqlite } = fixture();
		sqlite.exec(`
			INSERT INTO cms_deprovision_operations (id, organization_id, slug, status, created_at) VALUES
				('old', 'org-1', 'example', 'succeeded', '2026-01-01 00:00:00'),
				('new', 'org-1', 'example', 'succeeded', '2026-02-01 00:00:00'),
				('running', 'org-1', 'example', 'running', '2026-03-01 00:00:00'),
				('other', 'org-1', 'elsewhere', 'succeeded', '2026-04-01 00:00:00');
			UPDATE cms_sites SET organization_id = 'org-2' WHERE id = 'site-1';
		`);
		expect(
			await getLatestSucceededCmsDeprovisionBySlug(db, site.slug),
		).toBeNull();
		sqlite.exec("DELETE FROM cms_sites WHERE id = 'site-1'");
		expect(
			await getLatestSucceededCmsDeprovisionBySlug(db, site.slug),
		).toMatchObject({
			id: "new",
		});
	});
});
