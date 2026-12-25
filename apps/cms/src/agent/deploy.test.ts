import type { CmsDatabase } from "@tedix/db/queries/cms-control-plane/client";
import {
	closeCmsRestoreFence,
	getCmsRestoreFenceState,
} from "@tedix/db/queries/cms-restore-fences/fences";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { rollback, listVersions, type DeployContext } from "./deploy";
import { listTenantBundleVersions } from "@tedix/provisioning/cms";

const activate = vi.hoisted(() => vi.fn());
vi.mock("@tedix/provisioning/cms", () => ({
	activateTenantBundleVersion: activate,
	listTenantBundleVersions: vi.fn(),
}));

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	try {
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-one', 'One', 'one');
			INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url)
			VALUES ('site-one', 'org-one', 'one', 'One', 'https://one.test');
		`);
	} catch (error) {
		await close();
		throw error;
	}
	const ctx = {
		config: { environment: "production" },
		platformDb: db,
		bundlesBucket: {} as R2Bucket,
		sandbox: {} as DeployContext["sandbox"],
	} satisfies DeployContext;
	return { close, ctx, db };
}

describe("manual CMS bundle rollback restore permit", () => {
	beforeEach(() => {
		activate.mockReset();
	});

	it("does not invoke bundle activation for a fenced site", async () => {
		const { close, ctx, db } = await fixture();
		try {
			await closeCmsRestoreFence(db, {
				siteId: "site-one",
				slug: "one",
				generation: "g1",
				captureId: "c1",
			});
			await expect(rollback(ctx, "one", 4)).rejects.toThrow("permit denied");
			expect(activate).not.toHaveBeenCalled();
		} finally {
			await close();
		}
	});

	it("holds the permit through activation and releases it on failure", async () => {
		const { close, ctx, db } = await fixture();
		try {
			let finish!: (value: { success: false; error: string }) => void;
			activate.mockImplementation(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			);
			const task = rollback(ctx, "one", 4);
			await vi.waitFor(() => expect(activate).toHaveBeenCalledOnce());
			expect(
				(await getCmsRestoreFenceState(db, { siteId: "site-one", slug: "one" }))
					.inFlight,
			).toBe(1);
			finish({ success: false, error: "missing bundle" });
			await expect(task).rejects.toThrow("Rollback failed: missing bundle");
			expect(
				(await getCmsRestoreFenceState(db, { siteId: "site-one", slug: "one" }))
					.inFlight,
			).toBe(0);
		} finally {
			await close();
		}
	});
});

describe("theme version release inputs", () => {
	it("lists release hashes and renderer versions, with unknown legacy releases as null", async () => {
		const release = {
			version: 1,
			templateSlug: "marketing",
			upstreamStarterRevision: "a".repeat(40),
			lockedTemplateSnapshotHash: "b".repeat(64),
			dependencyLockHash: "c".repeat(64),
			supportedBlocks: { hero: [1, 2] },
		};
		vi.mocked(listTenantBundleVersions).mockResolvedValue([
			{
				version: 2,
				etag: "etag",
				isActive: true,
				deployedAt: "2026-12-01T00:00:00.000Z",
				summary: null,
				sourceRevision: null,
			},
			{
				version: 1,
				etag: "old",
				isActive: false,
				deployedAt: "2026-12-01T00:00:00.000Z",
				summary: null,
				sourceRevision: null,
			},
		]);
		const get = vi.fn(async (key: string) =>
			key === "site-a/v2/theme-release.json"
				? { json: async () => release }
				: null,
		);
		const versions = await listVersions(
			{ get } as unknown as R2Bucket,
			{} as CmsDatabase,
			"site-a",
		);
		expect(versions.map((v) => v.release)).toEqual([release, null]);
		expect(get).toHaveBeenCalledWith("site-a/v1/theme-release.json");
	});
});
