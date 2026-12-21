import {
	getCmsAppMetadata,
	getCmsPrivacyBannerSetting,
	getCmsPublicBuildRoute,
	getCmsDefaultLocale,
} from "./storage";
import {
	closeCmsRestoreFence,
	getCmsRestoreFenceState,
	releaseCmsRestoreFence,
} from "@tedix/db/queries/cms-restore-fences/fences";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import * as coreClient from "@tedix/db/core-store/client";
import { coreQueryDb, withCoreStore } from "@tedix/db/core-store/scope";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	CmsUnknownProcessOutcomeError,
	hasExactCmsDeprovisionAuthority,
	getActiveCmsSiteForPermit,
	withCmsSiteRestorePermit,
	withExactCmsSiteRestorePermit,
} from "./cms-restore-permit";

vi.mock("@tedix/db/core-store/client", async (original) => ({
	...(await original<typeof coreClient>()),
}));

const restoreSites = `
		INSERT INTO cms_sites (id, organization_id, slug, name, status, canonical_url,
			template_slug, created_at, updated_at) VALUES
			('site-one', 'org-one', 'one', 'One', 'active', 'https://one.test', 'tedix', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
			('site-two', 'org-two', 'two', 'Two', 'active', 'https://two.test', 'tedix', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
`;

async function fixture() {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	await pg.engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-one', 'One', 'one'), ('org-two', 'Two', 'two'), ('other', 'Other', 'other');
		${restoreSites}
	`);
	return pg;
}

describe("CMS Builder restore permit", () => {
	it("rejects a queued callback from before restore release while admitting a new owner action", async () => {
		const { engine, db } = await fixture();
		const oldSite = { siteId: "site-one", slug: "one", restoreEpoch: 0 };
		const fence = {
			siteId: "site-one",
			slug: "one",
			generation: "g1",
			captureId: "c1",
		};
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
		let mutated = false;
		await expect(
			withExactCmsSiteRestorePermit(db, oldSite, async () => {
				mutated = true;
			}),
		).rejects.toThrow("permit denied");
		expect(mutated).toBe(false);
		await expect(
			withCmsSiteRestorePermit(db, "one", async () => "new action"),
		).resolves.toBe("new action");
		expect(
			(
				await engine.query(
					"SELECT restore_epoch FROM cms_sites WHERE id = 'site-one'",
				)
			).rows[0],
		).toEqual({ restore_epoch: 1 });
		await expect(
			withExactCmsSiteRestorePermit(
				db,
				{ siteId: "site-one", slug: "one", restoreEpoch: 1 },
				async () => {
					const { rows } = await engine.query(
						"SELECT restore_epoch, kind FROM cms_restore_permits WHERE site_id = 'site-one'",
					);
					return rows[0];
				},
			),
		).resolves.toEqual({ restore_epoch: 1, kind: "nested" });
	});
	it("requires a paused canonical site and matching running deprovision receipt", async () => {
		const { engine, db } = await fixture();
		const site = { siteId: "site-one", slug: "one" };
		expect(await hasExactCmsDeprovisionAuthority(db, site)).toBe(false);
		await engine.exec(
			"UPDATE cms_sites SET status = 'paused' WHERE id = 'site-one'",
		);
		expect(await hasExactCmsDeprovisionAuthority(db, site)).toBe(false);
		await engine.exec(`INSERT INTO cms_deprovision_operations
				(id, organization_id, slug, status, stage)
				VALUES ('site-one', 'org-one', 'one', 'queued', 'queued')`);
		expect(await hasExactCmsDeprovisionAuthority(db, site)).toBe(false);
		await engine.exec(
			"UPDATE cms_deprovision_operations SET status = 'running' WHERE id = 'site-one'",
		);
		expect(await hasExactCmsDeprovisionAuthority(db, site)).toBe(true);
		await engine.exec(
			"UPDATE cms_deprovision_operations SET organization_id = 'other' WHERE id = 'site-one'",
		);
		expect(await hasExactCmsDeprovisionAuthority(db, site)).toBe(false);
		await engine.exec(
			"UPDATE cms_deprovision_operations SET organization_id = 'org-one', authoring_app_id = 'other' WHERE id = 'site-one'",
		);
		expect(await hasExactCmsDeprovisionAuthority(db, site)).toBe(false);
	});

	it("denies a stale site ID after slug reuse and propagates a store failure", async () => {
		const { engine, db } = await fixture();
		await engine.exec(`
				UPDATE cms_sites SET status = 'paused' WHERE id = 'site-one';
				INSERT INTO cms_deprovision_operations
					(id, organization_id, slug, status, stage)
				VALUES ('site-one', 'org-one', 'one', 'running', 'Removing CMS resources');
				DELETE FROM cms_sites WHERE id = 'site-one';
				INSERT INTO cms_sites (id, organization_id, slug, name, status,
					canonical_url, template_slug, created_at, updated_at)
				VALUES ('replacement', 'org-one', 'one', 'Replacement', 'paused',
					'https://one.test', 'tedix', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
			`);
		expect(
			await hasExactCmsDeprovisionAuthority(db, {
				siteId: "site-one",
				slug: "one",
			}),
		).toBe(false);
		await engine.exec("DROP TABLE cms_deprovision_operations");
		await expect(
			hasExactCmsDeprovisionAuthority(db, {
				siteId: "replacement",
				slug: "one",
			}),
		).rejects.toThrow();
	});

	it("rejects a closed site before mutation while leaving another site available", async () => {
		const { db } = await fixture();
		await closeCmsRestoreFence(db, {
			siteId: "site-one",
			slug: "one",
			generation: "g1",
			captureId: "c1",
		});
		let mutated = false;
		await expect(
			withCmsSiteRestorePermit(db, "one", async () => {
				mutated = true;
			}),
		).rejects.toThrow("permit denied");
		expect(mutated).toBe(false);
		await expect(
			withCmsSiteRestorePermit(db, "two", async () => "allowed"),
		).resolves.toBe("allowed");
		expect(
			(await getCmsRestoreFenceState(db, { siteId: "site-two", slug: "two" }))
				.inFlight,
		).toBe(0);
	});

	it("holds the permit across the asynchronous mutation and releases after an error", async () => {
		const { db } = await fixture();
		let rejectOperation!: (reason: Error) => void;
		const operation = new Promise<void>((_resolve, reject) => {
			rejectOperation = reject;
		});
		let entered!: () => void;
		const entry = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const task = withCmsSiteRestorePermit(db, "one", async () => {
			entered();
			await operation;
		});
		await entry;
		expect(
			(await getCmsRestoreFenceState(db, { siteId: "site-one", slug: "one" }))
				.inFlight,
		).toBe(1);
		expect(
			await closeCmsRestoreFence(db, {
				siteId: "site-one",
				slug: "one",
				generation: "g1",
				captureId: "c1",
			}),
		).toBe(true);
		rejectOperation(new Error("mutation failed"));
		await expect(task).rejects.toThrow("mutation failed");
		expect(
			(await getCmsRestoreFenceState(db, { siteId: "site-one", slug: "one" }))
				.inFlight,
		).toBe(0);
	});

	it("fails closed when the database cannot admit the permit", async () => {
		const { engine, db } = await fixture();
		await engine.exec("DROP TABLE cms_restore_permits");
		let mutated = false;
		await expect(
			withCmsSiteRestorePermit(db, "one", async () => {
				mutated = true;
			}),
		).rejects.toThrow();
		expect(mutated).toBe(false);
	});

	it("rejects a stale site identity after its slug is reused", async () => {
		const { engine, db } = await fixture();
		await engine.exec(`
				DELETE FROM cms_sites WHERE id = 'site-one';
				INSERT INTO cms_sites (id, organization_id, slug, name, status,
					canonical_url, template_slug, created_at, updated_at)
				VALUES ('replacement', 'org-one', 'one', 'Replacement', 'active',
					'https://one.test', 'tedix', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
			`);
		let mutated = false;
		await expect(
			withExactCmsSiteRestorePermit(
				db,
				{ siteId: "site-one", slug: "one", restoreEpoch: 0 },
				async () => {
					mutated = true;
				},
			),
		).rejects.toThrow("permit denied");
		expect(mutated).toBe(false);
		await expect(
			withExactCmsSiteRestorePermit(
				db,
				{ siteId: "replacement", slug: "one", restoreEpoch: 0 },
				async () => "allowed",
			),
		).resolves.toBe("allowed");
	});

	it("rejects an old payload without a site ID and a deprovisioned site", async () => {
		const { engine, db } = await fixture();
		let mutated = false;
		await expect(
			withExactCmsSiteRestorePermit(
				db,
				{
					siteId: undefined as unknown as string,
					slug: "one",
					restoreEpoch: 0,
				},
				async () => {
					mutated = true;
				},
			),
		).rejects.toThrow("exact site identity required");
		await engine.exec(
			"INSERT INTO cms_deprovision_operations (id, organization_id, slug, status, stage) VALUES ('site-one', 'org-one', 'one', 'running', 'Removing CMS resources')",
		);
		await expect(
			withExactCmsSiteRestorePermit(
				db,
				{ siteId: "site-one", slug: "one", restoreEpoch: 0 },
				async () => {
					mutated = true;
				},
			),
		).rejects.toThrow("permit denied");
		expect(mutated).toBe(false);
	});

	it("releases ordinary build errors even when the uncertainty policy is enabled", async () => {
		const { db } = await fixture();
		await expect(
			withExactCmsSiteRestorePermit(
				db,
				{ siteId: "site-one", slug: "one", restoreEpoch: 0 },
				async () => {
					throw new Error("build failed with a known outcome");
				},
				{ retainPermitOnUnknownProcessOutcome: true },
			),
		).rejects.toThrow("build failed with a known outcome");
		expect(
			(await getCmsRestoreFenceState(db, { siteId: "site-one", slug: "one" }))
				.inFlight,
		).toBe(0);
	});

	it("retains a durable drain blocker only for an opted-in unknown build outcome", async () => {
		const { db } = await fixture();
		await expect(
			withExactCmsSiteRestorePermit(
				db,
				{ siteId: "site-one", slug: "one", restoreEpoch: 0 },
				async () => {
					throw new CmsUnknownProcessOutcomeError("build outcome unknown");
				},
				{ retainPermitOnUnknownProcessOutcome: true },
			),
		).rejects.toThrow("build outcome unknown");
		expect(
			(await getCmsRestoreFenceState(db, { siteId: "site-one", slug: "one" }))
				.inFlight,
		).toBe(1);
		expect(
			await closeCmsRestoreFence(db, {
				siteId: "site-one",
				slug: "one",
				generation: "g1",
				captureId: "c1",
			}),
		).toBe(true);
		await expect(
			withExactCmsSiteRestorePermit(
				db,
				{ siteId: "site-one", slug: "one", restoreEpoch: 0 },
				async () => "unexpected",
			),
		).rejects.toThrow("permit denied");
		await expect(
			withExactCmsSiteRestorePermit(
				db,
				{ siteId: "site-two", slug: "two", restoreEpoch: 0 },
				async () => "allowed",
			),
		).resolves.toBe("allowed");
	});

	it("releases unknown-outcome errors without the explicit build policy", async () => {
		const { db } = await fixture();
		await expect(
			withExactCmsSiteRestorePermit(
				db,
				{ siteId: "site-one", slug: "one", restoreEpoch: 0 },
				async () => {
					throw new CmsUnknownProcessOutcomeError("unobserved");
				},
			),
		).rejects.toThrow("unobserved");
		expect(
			(await getCmsRestoreFenceState(db, { siteId: "site-one", slug: "one" }))
				.inFlight,
		).toBe(0);
	});
});

it("uses the Postgres scope for restore admission and release", async () => {
	const pg = await fixture();
	const unusedD1 = {
		prepare: () => {
			throw new Error("unexpected D1 access");
		},
	} as unknown as D1Database;
	const env = { CORE_STORE: "postgres" as const, DB: unusedD1 };
	const close = vi.fn(async () => {});
	const create = vi
		.spyOn(coreClient, "createCoreStore")
		.mockResolvedValue({ db: pg.db, close });
	try {
		await pg.engine.exec(
			`UPDATE cms_sites SET config = '{"blog":{"defaultLocale":"de","privacyBannerEnabled":true}}' WHERE slug = 'one'`,
		);
		await withCoreStore(env, async () => {
			const db = coreQueryDb(env);
			const site = await getActiveCmsSiteForPermit(db, "one");
			expect(await getCmsAppMetadata(db, "one")).toEqual({
				blog: { defaultLocale: "de", privacyBannerEnabled: true },
			});
			expect(await getCmsDefaultLocale(db, "one")).toBe("de");
			expect(await getCmsPrivacyBannerSetting(db, "one")).toBe(true);
			expect(await getCmsPublicBuildRoute(db, "one")).toEqual({
				publicSiteUrl: "https://one.test",
				publicPathPrefix: null,
			});
			await expect(
				withExactCmsSiteRestorePermit(db, site, async () => {
					expect((await getCmsRestoreFenceState(db, site)).inFlight).toBe(1);
					return "admitted";
				}),
			).resolves.toBe("admitted");
			expect((await getCmsRestoreFenceState(db, site)).inFlight).toBe(0);
			const mutate = vi.fn(async () => {});
			await expect(
				withExactCmsSiteRestorePermit(db, { ...site, restoreEpoch: 1 }, mutate),
			).rejects.toThrow("permit denied");
			expect(mutate).not.toHaveBeenCalled();
			await closeCmsRestoreFence(db, {
				...site,
				generation: "scope-fence",
				captureId: "capture",
			});
			await expect(
				withExactCmsSiteRestorePermit(db, site, mutate),
			).rejects.toThrow("permit denied");
			expect(mutate).not.toHaveBeenCalled();
		});
		expect(close).toHaveBeenCalledOnce();
	} finally {
		create.mockRestore();
	}
});
