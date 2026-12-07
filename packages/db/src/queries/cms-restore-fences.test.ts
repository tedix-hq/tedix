import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it } from "vite-plus/test";
import { adaptPostgresClient } from "../core-store/postgres";
import { createDbQueryClient } from "../query-client";
import { getPostgresRelations } from "../schema-pg/relations";
import { createD1Facade } from "../test/d1-facade";
import {
	abortCmsCaptureCronPause,
	assertCmsCaptureCronPause,
	claimCmsCaptureCronPause,
	checkCmsRestoreWriteAdmission,
	closeCmsRestoreFence,
	countCmsRestorePermitsForSite,
	countCmsRestoreAdministrativePermitsForSite,
	deleteCmsRestoreRuntimePermits,
	deleteExpiredCmsBundleRetentionPermits,
	deleteExpiredCmsRestorePermitLeases,
	cmsRestoreLeasePermit,
	renewCmsRestorePermitLease,
	confirmCmsCaptureCronPause,
	enterCmsProvisioningPermit,
	enterCmsRestorePermit,
	getCmsRestoreFenceState,
	getCmsRestoreEpoch,
	leaveCompletedCmsScheduledPermit,
	leaveCmsRestorePermit,
	listCmsLegacyPermitSkippedSites,
	reconcileCmsRestoreOuterPermits,
	releaseCmsCaptureCronPause,
	releaseCmsRestoreFence,
} from "./cms-restore-fences";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
		CREATE TABLE cms_sites (
			id TEXT PRIMARY KEY,
			slug TEXT NOT NULL UNIQUE,
			status TEXT NOT NULL,
			restore_epoch INTEGER NOT NULL DEFAULT 0
		);
		INSERT INTO cms_sites (id, slug, status) VALUES
			('site-1', 'one', 'active'),
			('site-2', 'two', 'active'),
			('site-3', 'three', 'paused'),
			('site-4', 'four', 'provisioning');
		CREATE TABLE cms_restore_fences (
			site_id TEXT PRIMARY KEY,
			slug TEXT NOT NULL,
			generation TEXT NOT NULL,
			capture_id TEXT NOT NULL,
			restore_epoch INTEGER,
			closed_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
		);
		CREATE TABLE cms_capture_cron_pauses (
			site_id TEXT PRIMARY KEY,
			slug TEXT NOT NULL,
			capture_id TEXT NOT NULL,
			expires_at_unix INTEGER NOT NULL,
			drained_at_unix INTEGER
		);
		CREATE TABLE cms_restore_permits (
			id TEXT PRIMARY KEY,
			site_id TEXT NOT NULL,
			slug TEXT NOT NULL,
			restore_epoch INTEGER NOT NULL DEFAULT 0,
			kind TEXT NOT NULL,
			entered_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
		);
		CREATE INDEX cms_restore_permits_site_slug_idx
			ON cms_restore_permits(site_id, slug);
		CREATE TABLE cms_deprovision_operations (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			slug TEXT NOT NULL,
			authoring_app_id TEXT,
			status TEXT NOT NULL DEFAULT 'queued'
		);
	`);
	return {
		db: createDbQueryClient(createD1Facade(sqlite)),
		sqlite,
	};
}

const one = {
	siteId: "site-1",
	slug: "one",
	restoreEpoch: 0,
	kind: "outer" as const,
};
const two = {
	siteId: "site-2",
	slug: "two",
	restoreEpoch: 0,
	kind: "outer" as const,
};
const closed = { ...one, generation: "generation-1", captureId: "capture-1" };

describe("CMS restore fence", () => {
	it("ignores runtime leftovers while preserving unknown administrative outcomes until explicit completion", async () => {
		const { db, sqlite } = fixture();
		const runtime = [
			{ ...one, kind: "outer" as const, permitId: "outer-leftover" },
			{ ...one, kind: "nested" as const, permitId: "lease:v1:nested-leftover" },
			{ ...one, kind: "scheduled" as const, permitId: "scheduled-leftover" },
		];
		const admin = {
			...one,
			kind: "nested" as const,
			slug: "old-slug",
			permitId: "admin:cms-agent:unknown",
		};
		for (const permit of [
			...runtime,
			{ ...admin, slug: one.slug },
			{ ...two, permitId: "other" },
		])
			expect(await enterCmsRestorePermit(db, permit)).toBe(true);
		sqlite.exec(
			"UPDATE cms_restore_permits SET slug = 'old-slug' WHERE id = 'admin:cms-agent:unknown'",
		);
		expect(
			await countCmsRestoreAdministrativePermitsForSite(db, one.siteId),
		).toBe(1);
		expect(await deleteCmsRestoreRuntimePermits(db, closed)).toBe(0);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		expect(
			await deleteCmsRestoreRuntimePermits(db, {
				...closed,
				generation: "wrong",
			}),
		).toBe(0);
		expect(await countCmsRestorePermitsForSite(db, one.siteId)).toBe(4);
		expect(await deleteCmsRestoreRuntimePermits(db, closed)).toBe(3);
		expect(await countCmsRestorePermitsForSite(db, two.siteId)).toBe(1);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		expect(await leaveCmsRestorePermit(db, admin)).toBe(true);
		expect(
			await countCmsRestoreAdministrativePermitsForSite(db, one.siteId),
		).toBe(0);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
		expect(await checkCmsRestoreWriteAdmission(db, one)).toBe(false);
	});

	it("reclaims legacy rows at the retirement boundary while preserving administrative and live leased holders", async () => {
		const { db, sqlite } = fixture();
		sqlite.exec(`
			INSERT INTO cms_restore_permits (id, site_id, slug, kind, entered_at) VALUES
				('old-nested', 'site-1', 'one', 'nested', '2026-11-21 05:59:59'),
				('old-outer', 'site-1', 'one', 'outer', '2026-11-21 05:59:59'),
				('old-scheduled', 'site-1', 'one', 'scheduled', '2026-11-21 05:59:59'),
				('at-cutoff', 'site-1', 'one', 'nested', '2026-11-21 06:00:00'),
				('admin:cms-agent:unknown', 'site-1', 'one', 'nested', '2000-01-01'),
				('lease:v1:live', 'site-1', 'one', 'nested', '2026-11-22 05:59:59');
		`);
		expect(
			await deleteExpiredCmsRestorePermitLeases(db, {
				limit: 1_000,
				now: "2026-11-22 05:59:59",
			}),
		).toEqual([]);
		const removed = await deleteExpiredCmsRestorePermitLeases(db, {
			limit: 1_000,
			now: "2026-11-22 06:00:00",
		});
		expect(removed.map((row) => row.id).sort()).toEqual([
			"old-nested",
			"old-outer",
			"old-scheduled",
		]);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		for (const permitId of ["at-cutoff", "admin:cms-agent:unknown"])
			expect(
				await leaveCmsRestorePermit(db, { ...one, kind: "nested", permitId }),
			).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		expect(
			await leaveCmsRestorePermit(db, {
				...one,
				kind: "nested",
				permitId: "lease:v1:live",
			}),
		).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
	});

	it("skips legacy claims for unfinished teardown and recovery records, then reclaims after completion", async () => {
		const { db, sqlite } = fixture();
		const now = "2026-11-22 06:00:00";
		sqlite.exec(`
			INSERT INTO cms_restore_permits (id, site_id, slug, kind, entered_at) VALUES
				('old-one', 'site-1', 'one', 'nested', '2000-01-01'),
				('old-two', 'site-2', 'two', 'scheduled', '2000-01-01'),
				('old-three', 'site-3', 'three', 'outer', '2000-01-01');
			INSERT INTO cms_deprovision_operations (id, organization_id, slug, status)
				VALUES ('site-1', 'org', 'one', 'running');
			INSERT INTO cms_restore_fences (site_id, slug, generation, capture_id)
				VALUES ('site-2', 'two', 'generation', 'capture');
			INSERT INTO cms_capture_cron_pauses (site_id, slug, capture_id, expires_at_unix)
				VALUES ('site-3', 'three', 'capture', 1);
		`);
		for (const status of ["queued", "running", "failed"]) {
			sqlite
				.prepare("UPDATE cms_deprovision_operations SET status = ?")
				.run(status);
			expect(
				await deleteExpiredCmsRestorePermitLeases(db, { limit: 1_000, now }),
			).toEqual([]);
		}
		expect(await listCmsLegacyPermitSkippedSites(db, now)).toEqual([
			{ siteId: "site-1" },
			{ siteId: "site-2" },
			{ siteId: "site-3" },
		]);
		sqlite.exec(`
			UPDATE cms_deprovision_operations SET status = 'succeeded';
			DELETE FROM cms_restore_fences;
			DELETE FROM cms_capture_cron_pauses;
		`);
		expect(
			await deleteExpiredCmsRestorePermitLeases(db, {
				limit: 1,
				siteId: "site-1",
				now,
			}),
		).toEqual([{ id: "old-one", siteId: "site-1", kind: "nested" }]);
		expect(
			await deleteExpiredCmsRestorePermitLeases(db, { limit: 1_000, now }),
		).toHaveLength(2);
		expect(await listCmsLegacyPermitSkippedSites(db, now)).toEqual([]);
	});

	it("sweeps lost leases without passing a renewed holder or reviving an expired generation", async () => {
		const { db, sqlite } = fixture();
		const active = cmsRestoreLeasePermit({
			...one,
			kind: "nested",
			permitId: "active",
		});
		const expired = cmsRestoreLeasePermit({
			...one,
			kind: "nested",
			permitId: "expired",
		});
		const other = cmsRestoreLeasePermit({
			...two,
			kind: "scheduled",
			permitId: "other",
		});
		const legacy = {
			...one,
			kind: "nested" as const,
			permitId: crypto.randomUUID(),
		};
		for (const permit of [active, expired, other, legacy])
			expect(await enterCmsRestorePermit(db, permit)).toBe(true);
		sqlite.exec("UPDATE cms_restore_permits SET entered_at = '2000-01-01'");
		sqlite
			.prepare(
				"UPDATE cms_restore_permits SET entered_at = datetime('now', '-60 seconds') WHERE id = ?",
			)
			.run(active.permitId);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		for (const mismatch of [
			{ siteId: "site-2" },
			{ slug: "two" },
			{ restoreEpoch: 1 },
			{ kind: "scheduled" as const },
		])
			expect(
				await renewCmsRestorePermitLease(db, { ...active, ...mismatch }),
			).toBe(false);
		expect(await renewCmsRestorePermitLease(db, active)).toBe(true);
		expect(await renewCmsRestorePermitLease(db, expired)).toBe(false);
		expect(
			await deleteExpiredCmsRestorePermitLeases(db, {
				siteId: one.siteId,
				limit: 1,
			}),
		).toEqual([{ id: expired.permitId, siteId: one.siteId, kind: "nested" }]);
		expect(await renewCmsRestorePermitLease(db, expired)).toBe(false);
		expect(
			await deleteExpiredCmsRestorePermitLeases(db, {
				siteId: one.siteId,
				limit: 1,
			}),
		).toEqual([]);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		expect(
			sqlite
				.prepare("SELECT id FROM cms_restore_permits ORDER BY id")
				.all()
				.map((row) => row.id),
		).toEqual([active.permitId, other.permitId, legacy.permitId].sort());
		expect(await leaveCmsRestorePermit(db, legacy)).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		expect(await leaveCmsRestorePermit(db, active)).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
	});

	it("reclaims only expired cron retention permits, bounded and scoped to the exact site", async () => {
		const { db, sqlite } = fixture();
		sqlite.exec(`
			INSERT INTO cms_restore_permits (id, site_id, slug, kind, entered_at) VALUES
				('bundle-retention:old-1', 'site-1', 'one', 'scheduled', datetime('now', '-2 hours')),
				('bundle-retention:old-2', 'site-1', 'one', 'scheduled', datetime('now', '-2 hours')),
				('bundle-retention:other-site', 'site-2', 'one', 'scheduled', datetime('now', '-2 hours')),
				('bundle-retention:other-slug', 'site-1', 'two', 'scheduled', datetime('now', '-2 hours')),
				('bundle-retention:recent', 'site-1', 'one', 'scheduled', datetime('now', '-59 minutes')),
				('bundle-retention:nested', 'site-1', 'one', 'nested', datetime('now', '-3 days')),
				('unknown-scheduled', 'site-1', 'one', 'scheduled', datetime('now', '-3 days')),
				('unknown-outer', 'site-1', 'one', 'outer', datetime('now', '-3 days'));
		`);
		const sweep = () =>
			deleteExpiredCmsBundleRetentionPermits(db, { site: one, limit: 1 });
		expect(await sweep()).toBe(1);
		expect(await sweep()).toBe(1);
		expect(await sweep()).toBe(0);
		expect(
			sqlite
				.prepare("SELECT id FROM cms_restore_permits ORDER BY id")
				.all()
				.map((row) => row.id),
		).toEqual([
			"bundle-retention:nested",
			"bundle-retention:other-site",
			"bundle-retention:other-slug",
			"bundle-retention:recent",
			"unknown-outer",
			"unknown-scheduled",
		]);
		expect(
			await deleteExpiredCmsBundleRetentionPermits(db, { limit: 100 }),
		).toBe(2);
	});

	it("checks write admission independently of an existing permit and rejects stale epochs after release", async () => {
		const { db, sqlite } = fixture();
		const writer = { ...one, permitId: "cached" };
		expect(await enterCmsRestorePermit(db, writer)).toBe(true);
		expect(await checkCmsRestoreWriteAdmission(db, writer)).toBe(true);
		expect(
			await checkCmsRestoreWriteAdmission(db, { ...writer, slug: "wrong" }),
		).toBe(false);
		expect(
			await checkCmsRestoreWriteAdmission(db, {
				...writer,
				siteId: two.siteId,
			}),
		).toBe(false);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		expect(await checkCmsRestoreWriteAdmission(db, writer)).toBe(false);
		expect(await leaveCmsRestorePermit(db, writer)).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
		expect(await checkCmsRestoreWriteAdmission(db, writer)).toBe(false);
		expect(
			await checkCmsRestoreWriteAdmission(db, { ...writer, restoreEpoch: 1 }),
		).toBe(true);
		sqlite.exec("UPDATE cms_sites SET status = 'paused' WHERE id = 'site-1'");
		expect(
			await checkCmsRestoreWriteAdmission(db, { ...writer, restoreEpoch: 1 }),
		).toBe(false);
	});

	it("releases completed scheduled owners idempotently without deleting conflicts", async () => {
		const { db } = fixture();
		const permit = {
			...one,
			kind: "scheduled" as const,
			permitId: "completed",
		};
		expect(await enterCmsRestorePermit(db, permit)).toBe(true);
		expect(
			await leaveCompletedCmsScheduledPermit(db, {
				...permit,
				restoreEpoch: 1,
			}),
		).toBe(false);
		expect(
			await leaveCompletedCmsScheduledPermit(db, { ...permit, kind: "nested" }),
		).toBe(false);
		expect(await countCmsRestorePermitsForSite(db, one.siteId)).toBe(1);
		expect(await leaveCompletedCmsScheduledPermit(db, permit)).toBe(true);
		expect(await leaveCompletedCmsScheduledPermit(db, permit)).toBe(true);
	});

	it("never reconciles an in-flight scheduled permit as an abandoned response", async () => {
		const { db } = fixture();
		const scheduled = { ...one, kind: "scheduled" as const, permitId: "cron" };
		expect(await enterCmsRestorePermit(db, scheduled)).toBe(true);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(0);
		expect(await getCmsRestoreFenceState(db, one)).toMatchObject({
			inFlight: 1,
		});
		expect(await leaveCmsRestorePermit(db, scheduled)).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
	});

	it("captures with leftover permits while excluding new exact-site scheduled admissions", async () => {
		const { db } = fixture();
		const capture = {
			siteId: one.siteId,
			slug: one.slug,
			captureId: "capture-1",
		};
		const scheduled = {
			...one,
			kind: "scheduled" as const,
			permitId: "cron-1",
		};
		expect(await enterCmsRestorePermit(db, scheduled)).toBe(true);
		expect(await claimCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
		expect(
			await enterCmsRestorePermit(db, { ...scheduled, permitId: "cron-2" }),
		).toBe(false);
		expect(
			await enterCmsRestorePermit(db, {
				...two,
				kind: "scheduled",
				permitId: "other-cron",
			}),
		).toBe(true);
		expect(
			await enterCmsRestorePermit(db, { ...one, permitId: "public-read" }),
		).toBe(true);
		expect(await countCmsRestorePermitsForSite(db, one.siteId)).toBe(2);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await assertCmsCaptureCronPause(db, capture)).toBe(true);
		expect(
			await releaseCmsCaptureCronPause(db, { ...capture, captureId: "wrong" }),
		).toBe(false);
		expect(await releaseCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await countCmsRestorePermitsForSite(db, one.siteId)).toBe(1);
		expect(await countCmsRestorePermitsForSite(db, two.siteId)).toBe(1);
		// A lost D1 response can replay the same exact release.
		expect(await releaseCmsCaptureCronPause(db, capture)).toBe(true);
		expect(
			await enterCmsRestorePermit(db, { ...scheduled, permitId: "cron-2" }),
		).toBe(true);
	});

	it("expires a crashed capture and never lets it release its replacement", async () => {
		const { db, sqlite } = fixture();
		const first = {
			siteId: one.siteId,
			slug: one.slug,
			captureId: "capture-1",
		};
		const second = { ...first, captureId: "capture-2" };
		expect(await claimCmsCaptureCronPause(db, first)).toBe(true);
		expect(await claimCmsCaptureCronPause(db, second)).toBe(false);
		sqlite.exec(
			"UPDATE cms_capture_cron_pauses SET expires_at_unix = unixepoch() - 1",
		);
		expect(await assertCmsCaptureCronPause(db, first)).toBe(false);
		expect(await confirmCmsCaptureCronPause(db, first)).toBe(false);
		expect(
			await enterCmsRestorePermit(db, {
				...one,
				kind: "scheduled",
				permitId: "resumed-cron",
			}),
		).toBe(true);
		expect(await claimCmsCaptureCronPause(db, second)).toBe(true);
		expect(await releaseCmsCaptureCronPause(db, first)).toBe(false);
		expect(await confirmCmsCaptureCronPause(db, first)).toBe(false);
		expect(await confirmCmsCaptureCronPause(db, second)).toBe(true);
	});

	it("aborts only the exact failed capture and clears its scheduled leftovers", async () => {
		const { db, sqlite } = fixture();
		const capture = {
			siteId: one.siteId,
			slug: one.slug,
			captureId: "failed-capture",
		};
		const scheduled = {
			...one,
			kind: "scheduled" as const,
			permitId: "in-flight-cron",
		};
		expect(await enterCmsRestorePermit(db, scheduled)).toBe(true);
		expect(await claimCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
		expect(
			await abortCmsCaptureCronPause(db, { ...capture, slug: "wrong" }),
		).toBe(0);
		expect(
			await abortCmsCaptureCronPause(db, { ...capture, siteId: two.siteId }),
		).toBe(0);
		expect(await abortCmsCaptureCronPause(db, capture)).toBe(1);
		expect(await abortCmsCaptureCronPause(db, capture)).toBe(0);
		expect(await countCmsRestorePermitsForSite(db, one.siteId)).toBe(0);
		expect(
			await enterCmsRestorePermit(db, { ...scheduled, permitId: "new-cron" }),
		).toBe(true);
		const replacement = { ...capture, captureId: "replacement" };
		expect(await claimCmsCaptureCronPause(db, replacement)).toBe(true);
		expect(await abortCmsCaptureCronPause(db, capture)).toBe(0);
		expect(
			await enterCmsRestorePermit(db, {
				...scheduled,
				permitId: "blocked-cron",
			}),
		).toBe(false);
		sqlite.exec(
			"UPDATE cms_capture_cron_pauses SET expires_at_unix = unixepoch() - 1",
		);
		expect(await abortCmsCaptureCronPause(db, replacement)).toBe(1);
	});

	it("never releases an expired or unconfirmed capture pause", async () => {
		const { db, sqlite } = fixture();
		const capture = {
			siteId: one.siteId,
			slug: one.slug,
			captureId: "capture-1",
		};
		expect(await claimCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await releaseCmsCaptureCronPause(db, capture)).toBe(false);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
		sqlite.exec(
			"UPDATE cms_capture_cron_pauses SET expires_at_unix = unixepoch() - 1",
		);
		expect(await releaseCmsCaptureCronPause(db, capture)).toBe(false);
		expect(
			sqlite
				.prepare(
					"SELECT capture_id FROM cms_capture_cron_pauses WHERE site_id = ?",
				)
				.get(capture.siteId),
		).toMatchObject({ capture_id: capture.captureId });
	});

	it("reconciles only stale outer permits after nested work drains", async () => {
		const { db } = fixture();
		expect(await enterCmsRestorePermit(db, { ...one, permitId: "outer" })).toBe(
			true,
		);
		expect(
			await enterCmsRestorePermit(db, {
				...one,
				permitId: "nested",
				kind: "nested",
			}),
		).toBe(true);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(0);
		expect(
			await leaveCmsRestorePermit(db, {
				...one,
				permitId: "nested",
				kind: "nested",
			}),
		).toBe(true);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(1);
		expect(await countCmsRestorePermitsForSite(db, one.siteId)).toBe(0);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(0);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
	});

	it("rejects wrong fence identity, old slug, other site, and post-release reclaim", async () => {
		const { db, sqlite } = fixture();
		expect(await enterCmsRestorePermit(db, { ...one, permitId: "outer" })).toBe(
			true,
		);
		expect(
			await enterCmsRestorePermit(db, { ...two, permitId: "other-site" }),
		).toBe(true);
		sqlite.exec(`INSERT INTO cms_restore_permits (id, site_id, slug, kind)
			VALUES ('old-slug', 'site-1', 'before-rename', 'outer')`);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(0);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		expect(
			await reconcileCmsRestoreOuterPermits(db, {
				...closed,
				generation: "wrong",
			}),
		).toBe(0);
		expect(
			await reconcileCmsRestoreOuterPermits(db, {
				...closed,
				captureId: "wrong",
			}),
		).toBe(0);
		expect(
			await reconcileCmsRestoreOuterPermits(db, {
				...closed,
				slug: "before-rename",
			}),
		).toBe(0);
		expect(
			await reconcileCmsRestoreOuterPermits(db, {
				...closed,
				siteId: two.siteId,
			}),
		).toBe(0);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(1);
		expect(
			sqlite.prepare("SELECT id FROM cms_restore_permits ORDER BY id").all(),
		).toEqual([{ id: "old-slug" }, { id: "other-site" }]);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		sqlite.exec("DELETE FROM cms_restore_permits WHERE id = 'old-slug'");
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
		expect(
			await enterCmsRestorePermit(db, {
				...one,
				restoreEpoch: 1,
				permitId: "fresh",
			}),
		).toBe(true);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(0);
		expect(await countCmsRestorePermitsForSite(db, one.siteId)).toBe(1);
	});

	it("pins new permits to a typed epoch and rotates once across close and release", async () => {
		const { db, sqlite } = fixture();
		expect(await getCmsRestoreEpoch(db, one)).toBe(0);
		expect(
			await enterCmsRestorePermit(db, {
				...one,
				permitId: "outer",
				kind: "outer",
			}),
		).toBe(true);
		expect(
			await enterCmsRestorePermit(db, {
				...one,
				permitId: "nested",
				kind: "nested",
			}),
		).toBe(true);
		expect(
			sqlite
				.prepare(
					"SELECT id, restore_epoch, kind FROM cms_restore_permits ORDER BY id",
				)
				.all(),
		).toEqual([
			{ id: "nested", restore_epoch: 0, kind: "nested" },
			{ id: "outer", restore_epoch: 0, kind: "outer" },
		]);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		expect(await getCmsRestoreEpoch(db, one)).toBe(1);
		expect(await closeCmsRestoreFence(db, closed)).toBe(false);
		expect(await getCmsRestoreEpoch(db, one)).toBe(1);
		expect(
			await enterCmsRestorePermit(db, {
				...one,
				permitId: "late",
				kind: "nested",
			}),
		).toBe(false);
		expect(await countCmsRestorePermitsForSite(db, one.siteId)).toBe(2);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		expect(
			await leaveCmsRestorePermit(db, {
				...one,
				permitId: "outer",
				kind: "nested",
			}),
		).toBe(false);
		expect(
			await leaveCmsRestorePermit(db, {
				...one,
				permitId: "nested",
				kind: "nested",
			}),
		).toBe(true);
		expect(
			await leaveCmsRestorePermit(db, {
				...one,
				permitId: "outer",
				kind: "outer",
			}),
		).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
		expect(
			await enterCmsRestorePermit(db, {
				...one,
				permitId: "stale",
				kind: "nested",
			}),
		).toBe(false);
		expect(
			await enterCmsRestorePermit(db, {
				...one,
				restoreEpoch: 1,
				permitId: "fresh",
			}),
		).toBe(true);
	});

	it("does not rotate a historical closed fence with a null epoch", async () => {
		const { db, sqlite } = fixture();
		sqlite.exec(`INSERT INTO cms_restore_fences (site_id, slug, generation, capture_id)
			VALUES ('site-1', 'one', 'generation-1', 'capture-1')`);
		expect(await closeCmsRestoreFence(db, closed)).toBe(false);
		expect(await getCmsRestoreEpoch(db, one)).toBe(0);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(0);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
	});

	it("admits only the exact provisioning site and blocks fences and teardown receipts", async () => {
		const { db, sqlite } = fixture();
		const provisioning = {
			siteId: "site-4",
			slug: "four",
			restoreEpoch: 0,
			kind: "outer" as const,
		};
		expect(
			await enterCmsProvisioningPermit(db, { ...provisioning, permitId: "p1" }),
		).toBe(true);
		expect(
			await enterCmsProvisioningPermit(db, { ...provisioning, permitId: "p1" }),
		).toBe(false);
		expect(
			await enterCmsProvisioningPermit(db, { ...one, permitId: "active" }),
		).toBe(false);
		expect(
			await enterCmsRestorePermit(db, { ...provisioning, permitId: "generic" }),
		).toBe(false);
		expect(
			await enterCmsProvisioningPermit(db, {
				...provisioning,
				slug: "wrong",
				permitId: "wrong",
			}),
		).toBe(false);
		sqlite.exec(`INSERT INTO cms_restore_fences (site_id, slug, generation, capture_id)
			VALUES ('site-4', 'four', 'generation', 'capture')`);
		expect(
			await enterCmsProvisioningPermit(db, {
				...provisioning,
				permitId: "fenced",
			}),
		).toBe(false);
		sqlite.exec("DELETE FROM cms_restore_fences WHERE site_id = 'site-4'");
		sqlite.exec(`INSERT INTO cms_deprovision_operations (id, organization_id, slug)
			VALUES ('site-4', 'org-1', 'four')`);
		expect(
			await enterCmsProvisioningPermit(db, {
				...provisioning,
				permitId: "retired",
			}),
		).toBe(false);
		expect(await getCmsRestoreFenceState(db, provisioning)).toMatchObject({
			inFlight: 1,
		});
		expect(
			await leaveCmsRestorePermit(db, { ...provisioning, permitId: "p1" }),
		).toBe(true);
	});

	it("admits only an exact active site and isolates another site", async () => {
		const { db } = fixture();
		expect(await enterCmsRestorePermit(db, { ...one, permitId: "p1" })).toBe(
			true,
		);
		expect(await enterCmsRestorePermit(db, { ...one, permitId: "p1" })).toBe(
			false,
		);
		expect(
			await enterCmsRestorePermit(db, {
				...one,
				slug: "wrong",
				permitId: "p2",
			}),
		).toBe(false);
		expect(
			await enterCmsRestorePermit(db, {
				siteId: "missing",
				slug: "missing",
				permitId: "p2",
				restoreEpoch: 0,
				kind: "outer",
			}),
		).toBe(false);
		expect(
			await enterCmsRestorePermit(db, {
				siteId: "site-3",
				slug: "three",
				permitId: "p2",
				restoreEpoch: 0,
				kind: "outer",
			}),
		).toBe(false);
		expect(await enterCmsRestorePermit(db, { ...two, permitId: "p2" })).toBe(
			true,
		);
		expect(await getCmsRestoreFenceState(db, one)).toMatchObject({
			fence: null,
			inFlight: 1,
		});
		expect(await getCmsRestoreFenceState(db, two)).toMatchObject({
			fence: null,
			inFlight: 1,
		});
	});

	it("closes admission atomically, drains owned permits, and releases exact generation and capture", async () => {
		const { db } = fixture();
		expect(await enterCmsRestorePermit(db, { ...one, permitId: "p1" })).toBe(
			true,
		);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		expect(await enterCmsRestorePermit(db, { ...one, permitId: "p2" })).toBe(
			false,
		);
		expect(await enterCmsRestorePermit(db, { ...two, permitId: "p2" })).toBe(
			true,
		);
		expect(
			await closeCmsRestoreFence(db, { ...closed, generation: "generation-2" }),
		).toBe(false);
		expect(await getCmsRestoreFenceState(db, one)).toMatchObject({
			fence: { generation: "generation-1", captureId: "capture-1" },
			inFlight: 1,
		});
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		expect(await leaveCmsRestorePermit(db, { ...two, permitId: "p1" })).toBe(
			false,
		);
		expect(await getCmsRestoreFenceState(db, one)).toMatchObject({
			inFlight: 1,
		});
		expect(await leaveCmsRestorePermit(db, { ...one, permitId: "p1" })).toBe(
			true,
		);
		expect(await leaveCmsRestorePermit(db, { ...one, permitId: "p1" })).toBe(
			false,
		);
		expect(
			await releaseCmsRestoreFence(db, { ...closed, generation: "stale" }),
		).toBe(false);
		expect(
			await releaseCmsRestoreFence(db, { ...closed, captureId: "wrong" }),
		).toBe(false);
		expect(await getCmsRestoreFenceState(db, one)).toMatchObject({
			inFlight: 0,
		});
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
		expect(await getCmsRestoreFenceState(db, one)).toMatchObject({
			fence: null,
			inFlight: 0,
		});
		expect(
			await enterCmsRestorePermit(db, {
				...one,
				restoreEpoch: 1,
				permitId: "p3",
			}),
		).toBe(true);
	});

	it("keeps orphan permits and closed fences until explicit reconciliation", async () => {
		const { db, sqlite } = fixture();
		expect(
			await enterCmsRestorePermit(db, { ...one, permitId: "orphan" }),
		).toBe(true);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		sqlite.exec("UPDATE cms_restore_permits SET entered_at = '2020-01-01'");
		expect(await getCmsRestoreFenceState(db, one)).toMatchObject({
			inFlight: 1,
		});
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		expect(await enterCmsRestorePermit(db, { ...one, permitId: "new" })).toBe(
			false,
		);
	});

	it("does not release while an old-slug permit still belongs to the immutable site", async () => {
		const { db, sqlite } = fixture();
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		sqlite.exec(`INSERT INTO cms_restore_permits (id, site_id, slug, kind)
			VALUES ('old-slug-permit', 'site-1', 'before-rename', 'outer')`);
		expect(await countCmsRestorePermitsForSite(db, one.siteId)).toBe(1);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		sqlite.exec("DELETE FROM cms_restore_permits WHERE id = 'old-slug-permit'");
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
	});

	it("keeps the immutable site fenced if its slug changes", async () => {
		const { db, sqlite } = fixture();
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		sqlite.exec("UPDATE cms_sites SET slug = 'renamed' WHERE id = 'site-1'");
		expect(
			await enterCmsRestorePermit(db, {
				siteId: "site-1",
				slug: "renamed",
				permitId: "after-rename",
				restoreEpoch: 0,
				kind: "outer",
			}),
		).toBe(false);
	});

	it("lets a replacement site close a fence after a deprovisioned site used its slug", async () => {
		const { db, sqlite } = fixture();
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		sqlite.exec("DELETE FROM cms_sites WHERE id = 'site-1'");
		sqlite.exec(
			"INSERT INTO cms_sites (id, slug, status) VALUES ('site-5', 'one', 'active')",
		);
		const replacement = {
			siteId: "site-5",
			slug: "one",
			generation: "generation-2",
			captureId: "capture-2",
		};
		expect(await closeCmsRestoreFence(db, replacement)).toBe(true);
		expect(
			await enterCmsRestorePermit(db, {
				...replacement,
				restoreEpoch: 0,
				kind: "outer",
				permitId: "p4",
			}),
		).toBe(false);
		expect(await getCmsRestoreFenceState(db, one)).toMatchObject({
			fence: { generation: "generation-1" },
		});
		expect(await getCmsRestoreFenceState(db, replacement)).toMatchObject({
			fence: { generation: "generation-2" },
		});
	});
});

// Every public CMS request and every 20 s lease renewal used to queue on one
// exclusive fleet lock. Only writes that change admission state may take it.
describe("CMS restore fence advisory locks on Postgres", () => {
	const EXCLUSIVE = "pg_advisory_xact_lock(hashtextextended('cms-write', 0))";
	const SHARED =
		"pg_advisory_xact_lock_shared(hashtextextended('cms-write', 0))";

	async function postgresFixture() {
		const engine = new PGlite();
		await engine.exec(`
			CREATE TABLE cms_sites (id text PRIMARY KEY, slug text NOT NULL UNIQUE,
				status text NOT NULL, restore_epoch bigint NOT NULL DEFAULT 0);
			INSERT INTO cms_sites (id, slug, status) VALUES ('site-1', 'one', 'active');
			CREATE TABLE cms_restore_fences (site_id text PRIMARY KEY, slug text NOT NULL,
				generation text NOT NULL, capture_id text NOT NULL, restore_epoch bigint,
				closed_at text NOT NULL DEFAULT '2026-11-29 00:00:00');
			CREATE TABLE cms_capture_cron_pauses (site_id text PRIMARY KEY,
				slug text NOT NULL, capture_id text NOT NULL,
				expires_at_unix bigint NOT NULL, drained_at_unix bigint);
			CREATE TABLE cms_restore_permits (id text PRIMARY KEY, site_id text NOT NULL,
				slug text NOT NULL, restore_epoch bigint NOT NULL DEFAULT 0,
				kind text NOT NULL, entered_at text NOT NULL);
			CREATE TABLE cms_deprovision_operations (id text PRIMARY KEY,
				organization_id text NOT NULL, slug text NOT NULL, status text NOT NULL);
		`);
		const batches: string[][] = [];
		const db = adaptPostgresClient(
			drizzle({ client: engine, relations: getPostgresRelations() }),
			(statements) => {
				batches.push(statements.map((statement) => statement.sql));
				return engine.transaction(async (transaction) => {
					const results = [];
					for (const statement of statements) {
						const result = await transaction.query(
							statement.sql,
							statement.params,
							{ rowMode: "array" },
						);
						results.push({
							rows: result.rows as unknown[][],
							count: result.affectedRows ?? result.rows.length,
							columns: result.fields.map((field) => field.name),
						});
					}
					return results;
				});
			},
		);
		const locks = async (run: () => Promise<unknown>) => {
			batches.length = 0;
			await run();
			const text = batches.flat().join("\n");
			return {
				exclusive: text.includes(EXCLUSIVE),
				shared: text.includes(SHARED),
				any: text.includes("pg_advisory"),
			};
		};
		return { db, engine, locks };
	}

	it("keeps renewal and sweeps off the fleet lock and orders admission against a close", async () => {
		const { db, engine, locks } = await postgresFixture();
		const live = cmsRestoreLeasePermit({ ...one, permitId: "live" });
		const expired = cmsRestoreLeasePermit({ ...one, permitId: "expired" });

		// Admission reads fence state: shared fleet lock plus the site key.
		expect(
			await locks(async () => {
				expect(await enterCmsRestorePermit(db, live)).toBe(true);
				expect(await enterCmsRestorePermit(db, expired)).toBe(true);
			}),
		).toEqual({ exclusive: false, shared: true, any: true });
		expect(
			await locks(async () =>
				expect(await checkCmsRestoreWriteAdmission(db, one)).toBe(true),
			),
		).toEqual({ exclusive: false, shared: true, any: true });

		await engine.query(
			"UPDATE cms_restore_permits SET entered_at = '2026-01-01 00:00:00' WHERE id = $1",
			[expired.permitId],
		);
		expect(
			await locks(async () => {
				expect(await renewCmsRestorePermitLease(db, live)).toBe(true);
				expect(await renewCmsRestorePermitLease(db, expired)).toBe(false);
			}),
		).toEqual({ exclusive: false, shared: false, any: false });
		expect(
			await locks(async () =>
				expect(
					await deleteExpiredCmsRestorePermitLeases(db, { limit: 1_000 }),
				).toEqual([
					{ id: expired.permitId, siteId: one.siteId, kind: "outer" },
				]),
			),
		).toEqual({ exclusive: false, shared: false, any: false });

		// A close changes admission state and still excludes every shared holder.
		expect(
			await locks(async () =>
				expect(await closeCmsRestoreFence(db, closed)).toBe(true),
			),
		).toEqual({ exclusive: true, shared: false, any: true });
		expect(await checkCmsRestoreWriteAdmission(db, one)).toBe(false);
		expect(
			await enterCmsRestorePermit(
				db,
				cmsRestoreLeasePermit({ ...one, permitId: "late" }),
			),
		).toBe(false);
		expect(await countCmsRestorePermitsForSite(db, one.siteId)).toBe(1);
		await engine.close();
	});
});
