import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import {
	createIsolatedDatabase,
	createPostgresSessionStore,
	migratedTemplate,
	testPostgresUrl,
} from "../test/test-postgres";
import {
	abortCmsCaptureCronPause,
	assertCmsCaptureCronPause,
	claimCmsCaptureCronPause,
	confirmCmsCaptureCronPause,
	releaseCmsCaptureCronPause,
} from "./cms-restore-fences/capture-cron-pauses";
import {
	checkCmsRestoreWriteAdmission,
	deleteExpiredCmsBundleRetentionPermits,
	enterCmsProvisioningPermit,
	enterCmsRestorePermit,
	leaveCompletedCmsScheduledPermit,
	leaveCmsRestorePermit,
} from "./cms-restore-fences/permits";
import {
	closeCmsRestoreFence,
	countCmsRestoreAdministrativePermitsForSite,
	deleteCmsRestoreRuntimePermits,
	getCmsRestoreFenceState,
	getCmsRestoreEpoch,
	reconcileCmsRestoreOuterPermits,
	releaseCmsRestoreFence,
} from "./cms-restore-fences/fences";
import {
	deleteExpiredCmsRestorePermitLeases,
	cmsRestoreLeasePermit,
	renewCmsRestorePermitLease,
} from "./cms-restore-fences/leases";

function permitIds(sqlite: DatabaseSync) {
	return sqlite
		.prepare("SELECT id FROM cms_restore_permits ORDER BY id")
		.all()
		.map((row) => row.id);
}

function fixture(onTestFinished: (cleanup: () => void) => void) {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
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
const capture = { siteId: one.siteId, slug: one.slug, captureId: "capture-1" };
const scheduled = { ...one, kind: "scheduled" as const, permitId: "cron" };

describe("CMS restore fence", () => {
	it("clears runtime leftovers only under the owning fence and preserves unknown administrative outcomes", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
		const runtime = [
			{ ...one, permitId: "outer-leftover" },
			cmsRestoreLeasePermit({
				...one,
				kind: "nested",
				permitId: "nested-leftover",
			}),
			scheduled,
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
		expect(await deleteCmsRestoreRuntimePermits(db, closed)).toBe(3);
		expect(permitIds(sqlite)).toEqual([admin.permitId, "other"]);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		expect(await leaveCmsRestorePermit(db, admin)).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
	});

	it("sweeps lost leases without passing a renewed holder or reviving an expired generation", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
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
		const admin = {
			...one,
			kind: "nested" as const,
			permitId: "admin:cms-agent:unknown",
		};
		for (const permit of [active, expired, other, admin])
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
		const sweep = () =>
			deleteExpiredCmsRestorePermitLeases(db, { siteId: one.siteId, limit: 1 });
		expect(await sweep()).toEqual([
			{ id: expired.permitId, siteId: one.siteId, kind: "nested" },
		]);
		expect(await renewCmsRestorePermitLease(db, expired)).toBe(false);
		expect(await sweep()).toEqual([]);
		expect(permitIds(sqlite)).toEqual([
			admin.permitId,
			active.permitId,
			other.permitId,
		]);
		expect(await leaveCmsRestorePermit(db, admin)).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		expect(await leaveCmsRestorePermit(db, active)).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
	});

	it("reclaims only expired cron retention permits, bounded and scoped to the exact site", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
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
		expect(permitIds(sqlite)).toEqual([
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

	it("releases completed scheduled owners idempotently without deleting conflicts", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
		expect(await enterCmsRestorePermit(db, scheduled)).toBe(true);
		expect(
			await leaveCompletedCmsScheduledPermit(db, {
				...scheduled,
				restoreEpoch: 1,
			}),
		).toBe(false);
		expect(
			await leaveCompletedCmsScheduledPermit(db, {
				...scheduled,
				kind: "nested",
			}),
		).toBe(false);
		expect(permitIds(sqlite)).toEqual([scheduled.permitId]);
		expect(await leaveCompletedCmsScheduledPermit(db, scheduled)).toBe(true);
		expect(await leaveCompletedCmsScheduledPermit(db, scheduled)).toBe(true);
		expect(permitIds(sqlite)).toEqual([]);
	});

	it("blocks new scheduled work only at the paused site and clears scheduled leftovers on release", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
		const next = { ...scheduled, permitId: "next-cron" };
		expect(await enterCmsRestorePermit(db, scheduled)).toBe(true);
		expect(await claimCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await releaseCmsCaptureCronPause(db, capture)).toBe(false);
		expect(await enterCmsRestorePermit(db, next)).toBe(false);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
		expect(
			await enterCmsRestorePermit(db, {
				...scheduled,
				siteId: two.siteId,
				slug: two.slug,
				permitId: "other-cron",
			}),
		).toBe(true);
		expect(
			await enterCmsRestorePermit(db, { ...one, permitId: "public-read" }),
		).toBe(true);
		expect(await assertCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await releaseCmsCaptureCronPause(db, capture)).toBe(true);
		expect(permitIds(sqlite)).toEqual(["other-cron", "public-read"]);
		// A lost D1 response can replay the same exact release.
		expect(await releaseCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await enterCmsRestorePermit(db, next)).toBe(true);
	});

	it("expires a crashed capture without letting it release its replacement", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
		const replacement = { ...capture, captureId: "replacement" };
		expect(await claimCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await claimCmsCaptureCronPause(db, replacement)).toBe(false);
		sqlite.exec(
			"UPDATE cms_capture_cron_pauses SET expires_at_unix = unixepoch() - 1",
		);
		expect(await assertCmsCaptureCronPause(db, capture)).toBe(false);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(false);
		expect(await releaseCmsCaptureCronPause(db, capture)).toBe(false);
		expect(await enterCmsRestorePermit(db, scheduled)).toBe(true);
		expect(await claimCmsCaptureCronPause(db, replacement)).toBe(true);
		expect(await releaseCmsCaptureCronPause(db, capture)).toBe(false);
		expect(await confirmCmsCaptureCronPause(db, replacement)).toBe(true);
		expect(permitIds(sqlite)).toEqual([scheduled.permitId]);
	});

	it("aborts only the exact failed capture and clears its scheduled leftovers", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
		expect(await enterCmsRestorePermit(db, scheduled)).toBe(true);
		expect(await claimCmsCaptureCronPause(db, capture)).toBe(true);
		expect(
			await abortCmsCaptureCronPause(db, { ...capture, slug: "wrong" }),
		).toBe(0);
		expect(
			await abortCmsCaptureCronPause(db, { ...capture, siteId: two.siteId }),
		).toBe(0);
		expect(await abortCmsCaptureCronPause(db, capture)).toBe(1);
		expect(await abortCmsCaptureCronPause(db, capture)).toBe(0);
		expect(await enterCmsRestorePermit(db, scheduled)).toBe(true);
		const replacement = { ...capture, captureId: "replacement" };
		expect(await claimCmsCaptureCronPause(db, replacement)).toBe(true);
		expect(await abortCmsCaptureCronPause(db, capture)).toBe(0);
		expect(permitIds(sqlite)).toEqual([scheduled.permitId]);
		sqlite.exec(
			"UPDATE cms_capture_cron_pauses SET expires_at_unix = unixepoch() - 1",
		);
		expect(await abortCmsCaptureCronPause(db, replacement)).toBe(1);
		expect(permitIds(sqlite)).toEqual([]);
	});

	it("reclaims only abandoned outer permits after nested work drains under the exact fence", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
		const outer = { ...one, permitId: "abandoned" };
		const nested = { ...one, kind: "nested" as const, permitId: "nested" };
		const leased = cmsRestoreLeasePermit({ ...one, permitId: "live" });
		for (const permit of [
			outer,
			nested,
			leased,
			scheduled,
			{ ...two, permitId: "other-site" },
		])
			expect(await enterCmsRestorePermit(db, permit)).toBe(true);
		sqlite.exec(`
			UPDATE cms_restore_permits SET entered_at = '2000-01-01' WHERE id = 'abandoned';
			INSERT INTO cms_restore_permits (id, site_id, slug, kind)
				VALUES ('old-slug', 'site-1', 'before-rename', 'outer');
		`);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(0);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		expect(await getCmsRestoreFenceState(db, one)).toMatchObject({
			inFlight: 4,
		});
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(0);
		expect(await leaveCmsRestorePermit(db, nested)).toBe(true);
		for (const mismatch of [
			{ generation: "wrong" },
			{ captureId: "wrong" },
			{ slug: "before-rename" },
			{ siteId: two.siteId },
		])
			expect(
				await reconcileCmsRestoreOuterPermits(db, { ...closed, ...mismatch }),
			).toBe(0);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(1);
		expect(permitIds(sqlite)).toEqual([
			scheduled.permitId,
			leased.permitId,
			"old-slug",
			"other-site",
		]);
		expect(await leaveCmsRestorePermit(db, leased)).toBe(true);
		expect(await leaveCmsRestorePermit(db, scheduled)).toBe(true);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		sqlite.exec("DELETE FROM cms_restore_permits WHERE id = 'old-slug'");
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
		const fresh = { ...outer, restoreEpoch: 1, permitId: "fresh" };
		expect(await enterCmsRestorePermit(db, fresh)).toBe(true);
		expect(await reconcileCmsRestoreOuterPermits(db, closed)).toBe(0);
		expect(await leaveCmsRestorePermit(db, fresh)).toBe(true);
	});

	it("rotates admission once on close and releases only the exact drained fence", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
		const writer = { ...one, permitId: "writer" };
		const next = { ...one, restoreEpoch: 1, permitId: "next" };
		expect(await enterCmsRestorePermit(db, writer)).toBe(true);
		sqlite.exec(`
			CREATE TRIGGER fail_epoch_rotation BEFORE UPDATE OF restore_epoch ON cms_sites
			BEGIN SELECT RAISE(ABORT, 'epoch rotation failed'); END;
		`);
		await expect(closeCmsRestoreFence(db, closed)).rejects.toThrow();
		expect(await getCmsRestoreFenceState(db, one)).toEqual({
			fence: null,
			inFlight: 1,
		});
		sqlite.exec("DROP TRIGGER fail_epoch_rotation");
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		expect(await closeCmsRestoreFence(db, closed)).toBe(false);
		expect(
			await closeCmsRestoreFence(db, { ...closed, generation: "competing" }),
		).toBe(false);
		expect(await getCmsRestoreEpoch(db, one)).toBe(1);
		expect(await checkCmsRestoreWriteAdmission(db, next)).toBe(false);
		expect(await enterCmsRestorePermit(db, next)).toBe(false);
		expect(await enterCmsRestorePermit(db, { ...two, permitId: "other" })).toBe(
			true,
		);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(false);
		expect(await leaveCmsRestorePermit(db, { ...writer, ...two })).toBe(false);
		expect(await leaveCmsRestorePermit(db, { ...writer, kind: "nested" })).toBe(
			false,
		);
		expect(await leaveCmsRestorePermit(db, writer)).toBe(true);
		expect(await leaveCmsRestorePermit(db, writer)).toBe(false);
		expect(
			await releaseCmsRestoreFence(db, { ...closed, generation: "stale" }),
		).toBe(false);
		expect(
			await releaseCmsRestoreFence(db, { ...closed, captureId: "wrong" }),
		).toBe(false);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
		expect(await checkCmsRestoreWriteAdmission(db, writer)).toBe(false);
		expect(await enterCmsRestorePermit(db, writer)).toBe(false);
		expect(await checkCmsRestoreWriteAdmission(db, next)).toBe(true);
		expect(await enterCmsRestorePermit(db, next)).toBe(true);
		expect(await leaveCmsRestorePermit(db, next)).toBe(true);
	});

	it("does not rotate a historical closed fence with a null epoch", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
		sqlite.exec(`INSERT INTO cms_restore_fences (site_id, slug, generation, capture_id)
			VALUES ('site-1', 'one', 'generation-1', 'capture-1')`);
		expect(await closeCmsRestoreFence(db, closed)).toBe(false);
		expect(await getCmsRestoreEpoch(db, one)).toBe(0);
		expect(await releaseCmsRestoreFence(db, closed)).toBe(true);
	});

	it("admits only the exact provisioning site and blocks fences and teardown receipts", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
		const provisioning = {
			siteId: "site-4",
			slug: "four",
			restoreEpoch: 0,
			kind: "outer" as const,
			permitId: "provision",
		};
		expect(await enterCmsProvisioningPermit(db, provisioning)).toBe(true);
		expect(await enterCmsProvisioningPermit(db, provisioning)).toBe(false);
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
		expect(permitIds(sqlite)).toEqual([provisioning.permitId]);
	});

	it("admits writes and permits only for an exact active site", async ({
		onTestFinished,
	}) => {
		const { db } = fixture(onTestFinished);
		for (const target of [
			{ ...one, slug: "wrong" },
			{ ...one, siteId: two.siteId },
			{ ...one, siteId: "site-3", slug: "three" },
			{ ...one, siteId: "missing", slug: "missing" },
		]) {
			expect(await checkCmsRestoreWriteAdmission(db, target)).toBe(false);
			expect(
				await enterCmsRestorePermit(db, { ...target, permitId: "denied" }),
			).toBe(false);
		}
		const permit = { ...one, permitId: "active" };
		expect(await checkCmsRestoreWriteAdmission(db, permit)).toBe(true);
		expect(await enterCmsRestorePermit(db, permit)).toBe(true);
		expect(await enterCmsRestorePermit(db, permit)).toBe(false);
	});

	it("keeps the immutable site fenced if its slug changes", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
		expect(await closeCmsRestoreFence(db, closed)).toBe(true);
		sqlite.exec("UPDATE cms_sites SET slug = 'renamed' WHERE id = 'site-1'");
		expect(
			await enterCmsRestorePermit(db, {
				siteId: "site-1",
				slug: "renamed",
				permitId: "after-rename",
				restoreEpoch: 1,
				kind: "outer",
			}),
		).toBe(false);
	});

	it("lets a replacement site close a fence after a deprovisioned site used its slug", async ({
		onTestFinished,
	}) => {
		const { db, sqlite } = fixture(onTestFinished);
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
				restoreEpoch: 1,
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

it("orders Postgres admission against the fleet lock without making lease maintenance wait", async ({
	onTestFinished,
}) => {
	const url = testPostgresUrl();
	const database = await createIsolatedDatabase(
		url,
		await migratedTemplate(url),
	);
	onTestFinished(database.drop);
	const { db, engine, close } = await createPostgresSessionStore(database.url);
	onTestFinished(close);
	const peer = await createPostgresSessionStore(database.url);
	onTestFinished(peer.close);
	await engine.exec(`
		INSERT INTO organizations (id, slug, name) VALUES ('org-1', 'test', 'Test');
		INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url)
			VALUES ('site-1', 'org-1', 'one', 'One', 'https://one.example.test');
		SET lock_timeout = '250ms';
	`);

	const live = cmsRestoreLeasePermit({ ...one, permitId: "live" });
	const expired = cmsRestoreLeasePermit({ ...one, permitId: "expired" });
	const late = cmsRestoreLeasePermit({ ...one, permitId: "late" });
	const lockTimeout = { code: "55P03" };

	await peer.engine.exec(
		"BEGIN; SELECT pg_advisory_xact_lock_shared(hashtextextended('cms-write', 0))",
	);
	expect(await enterCmsRestorePermit(db, live)).toBe(true);
	expect(await enterCmsRestorePermit(db, expired)).toBe(true);
	expect(await checkCmsRestoreWriteAdmission(db, one)).toBe(true);
	await expect(closeCmsRestoreFence(db, closed)).rejects.toMatchObject(
		lockTimeout,
	);
	await peer.engine.exec("ROLLBACK");

	await engine.query(
		"UPDATE cms_restore_permits SET entered_at = '2000-01-01 00:00:00' WHERE id = $1",
		[expired.permitId],
	);
	await peer.engine.exec(
		"BEGIN; SELECT pg_advisory_xact_lock(hashtextextended('cms-write', 0))",
	);
	await expect(enterCmsRestorePermit(db, late)).rejects.toMatchObject(
		lockTimeout,
	);
	await expect(checkCmsRestoreWriteAdmission(db, one)).rejects.toMatchObject(
		lockTimeout,
	);
	expect(await renewCmsRestorePermitLease(db, live)).toBe(true);
	expect(await deleteExpiredCmsRestorePermitLeases(db, { limit: 1 })).toEqual([
		{ id: expired.permitId, siteId: one.siteId, kind: "outer" },
	]);
	await peer.engine.exec("ROLLBACK");

	expect(await closeCmsRestoreFence(db, closed)).toBe(true);
});
