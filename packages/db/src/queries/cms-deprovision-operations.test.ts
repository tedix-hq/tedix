import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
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

async function fixture(
	status: "active" | "paused" | "provisioning" = "paused",
) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Org', 'org-1'), ('org-2', 'Other', 'org-2')",
	);
	await engine.query(
		`INSERT INTO apps (id, organization_id, name, slug, visibility)
		 VALUES ($1, $2, 'Authoring', 'authoring', $3)`,
		[
			site.authoringAppId,
			site.organizationId,
			status === "active" ? "private" : "disabled",
		],
	);
	await engine.query(
		`INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url, authoring_app_id, status, updated_at)
		 VALUES ($1, $2, $3, 'Example', 'https://example.test', $4, $5, '2026-01-01')`,
		[site.siteId, site.organizationId, site.slug, site.authoringAppId, status],
	);
	return {
		db,
		engine,
		siteState: async () =>
			(
				await engine.query(
					`SELECT cms_sites.status, apps.visibility
					 FROM cms_sites LEFT JOIN apps ON apps.id = $1
					 WHERE cms_sites.id = $2`,
					[site.authoringAppId, site.siteId],
				)
			).rows[0],
	};
}

describe("CMS deprovision operation ledger", () => {
	it("serializes archive against a restore close and keeps the authoring app paired", async () => {
		const { db, siteState } = await fixture("active");
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		expect(await pauseCmsSiteUnlessRestoring(db, lifecycle)).toBe(false);
		expect(await siteState()).toEqual({
			status: "active",
			visibility: "private",
		});

		await releaseCmsRestoreFence(db, fence);
		expect(await pauseCmsSiteUnlessRestoring(db, lifecycle)).toBe(true);
		expect(await closeCmsRestoreFence(db, fence)).toBe(false);
		expect(await siteState()).toEqual({
			status: "paused",
			visibility: "disabled",
		});
	});

	it("refuses unarchive under a closed restore fence without enabling its app", async () => {
		const { db, engine, siteState } = await fixture("active");
		await engine.exec(
			"UPDATE apps SET visibility = 'disabled' WHERE id = 'app-1'",
		);
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(false);
		expect(await siteState()).toEqual({
			status: "active",
			visibility: "disabled",
		});
	});

	it("does not pause a site with a mismatched owner or stale authoring app", async () => {
		const { db, engine, siteState } = await fixture("active");
		expect(
			await pauseCmsSiteUnlessRestoring(db, {
				...lifecycle,
				organizationId: "org-2",
			}),
		).toBe(false);
		expect(await siteState()).toEqual({
			status: "active",
			visibility: "private",
		});

		await engine.exec(
			"UPDATE cms_sites SET authoring_app_id = NULL WHERE id = 'site-1'",
		);
		expect(await pauseCmsSiteUnlessRestoring(db, lifecycle)).toBe(false);
		expect(await siteState()).toEqual({
			status: "active",
			visibility: "private",
		});
	});

	it("refuses reservation under a closed restore fence without leaving a receipt", async () => {
		const { db } = await fixture("active");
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
		const { db } = await fixture("active");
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
		const { db } = await fixture();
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
		const { db, engine, siteState } = await fixture();
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(true);
		expect(await siteState()).toEqual({
			status: "active",
			visibility: "private",
		});

		await engine.exec(`
			UPDATE cms_sites SET status = 'paused' WHERE id = 'site-1';
			UPDATE apps SET visibility = 'disabled' WHERE id = 'app-1';
		`);
		await reserveCmsDeprovisionOperation(db, site);
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(false);
		expect(await siteState()).toEqual({
			status: "paused",
			visibility: "disabled",
		});
	});

	it("does not unarchive a site whose authoring app belongs to another organization or is gone", async () => {
		const { db, engine, siteState } = await fixture();
		await engine.exec(
			"UPDATE apps SET organization_id = 'org-2' WHERE id = 'app-1'",
		);
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(false);
		expect(await siteState()).toEqual({
			status: "paused",
			visibility: "disabled",
		});

		await engine.exec("DELETE FROM apps WHERE id = 'app-1'");
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(false);
		expect(await siteState()).toEqual({ status: "paused", visibility: null });
	});

	it("never restores a site still provisioning", async () => {
		const { db, siteState } = await fixture("provisioning");
		expect(await restoreCmsSiteUnlessDeprovisioning(db, lifecycle)).toBe(false);
		expect(await siteState()).toEqual({
			status: "provisioning",
			visibility: "disabled",
		});
	});

	it("removes only the reserved site and its permits, keeping a tenant-scoped success receipt", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url, status, updated_at)
			VALUES ('site-2', 'org-2', 'other', 'Other', 'https://other.test', 'active', '2026-01-01');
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
		expect(
			(await engine.query("SELECT id FROM cms_sites ORDER BY id")).rows,
		).toEqual([{ id: "site-2" }]);
		expect(
			(await engine.query("SELECT id FROM cms_restore_permits ORDER BY id"))
				.rows,
		).toEqual([{ id: "other" }]);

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
		const { db, engine } = await fixture();
		await engine.exec(`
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
		await engine.exec("DELETE FROM cms_sites WHERE id = 'site-1'");
		expect(
			await getLatestSucceededCmsDeprovisionBySlug(db, site.slug),
		).toMatchObject({
			id: "new",
		});
	});
});
