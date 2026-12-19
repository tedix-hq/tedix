import { runInDurableObject } from "cloudflare:test";
import { env as workerEnv } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { fixedSiteCronPauseDecision } from "./cms-site-cron-pause";
import { CMS_SITE_DRILL_CONFIG_KEY } from "./cms-site-drill-identity";
import { databaseRecoveryBookmarkAdminResponse } from "./database-recovery-admin";
import type { EmDashDB } from "./emdash-db";
import { digestCmsRecoverySqlite, digestCmsSiteSqlite } from "./emdash-digest";
import type { Env } from "./env";

const { readSiteDrillReceipt } = vi.hoisted(() => ({
	readSiteDrillReceipt: vi.fn(),
}));
vi.mock("./cms-site-drill-receipt", async (importOriginal) => ({
	...(await importOriginal<typeof import("./cms-site-drill-receipt")>()),
	readSiteDrillReceipt,
}));

const site = {
	siteId: "00000000-0000-4000-8000-0000000000d1",
	slug: "site-drill-fixture",
};
const drill = {
	...site,
	version: 1 as const,
	captureId: "00000000-0000-4000-8000-0000000000ca",
	instanceId: "cms-site-restore-drill-fixture",
};
const { siteId, slug } = site;
const now = Date.parse("2026-09-29T03:00:00.000Z");
const control = {
	...site,
	version: 1,
	createdAt: new Date(now - 60_000).toISOString(),
	expiresAt: new Date(now + 60_000).toISOString(),
};
const expired = { ...control, expiresAt: new Date(now).toISOString() };

function storage(value: unknown = null) {
	const get = vi.fn(async () =>
		value === null ? null : { json: async () => value },
	);
	return { get } as unknown as R2Bucket & { get: typeof get };
}

describe("fixed disposable CMS cron pause", () => {
	beforeEach(() => {
		readSiteDrillReceipt.mockReset().mockResolvedValue(null);
	});

	it.each([
		["another site ID", { ...site, siteId: "another" }, drill],
		["another slug", { ...site, slug: "another" }, drill],
		["no designated drill", site, null],
	] as const)(
		"leaves cron alone without reading drill state for %s",
		async (_, identity, configured) => {
			const bucket = storage(control);
			expect(
				await fixedSiteCronPauseDecision(bucket, identity, configured, now),
			).toEqual({ pause: false });
			expect(bucket.get).not.toHaveBeenCalled();
			expect(readSiteDrillReceipt).not.toHaveBeenCalled();
		},
	);

	it("pauses during the control window and resumes at expiry without a drill", async () => {
		const bucket = storage(control);
		expect(await fixedSiteCronPauseDecision(bucket, site, drill, now)).toEqual({
			pause: true,
			reason: "active-control",
		});
		expect(
			await fixedSiteCronPauseDecision(
				bucket,
				site,
				drill,
				Date.parse(control.expiresAt),
			),
		).toEqual({ pause: false });
	});

	it.each([
		["expired", expired],
		["removed", null],
	] as const)(
		"keeps cron paused after the control is %s until the drill is verified",
		async (_, value) => {
			const bucket = storage(value);
			readSiteDrillReceipt.mockResolvedValue({ phase: "restore-scheduled" });
			expect(
				await fixedSiteCronPauseDecision(bucket, site, drill, now),
			).toEqual({
				pause: true,
				reason: "unfinished-drill",
			});
			readSiteDrillReceipt.mockResolvedValue({ phase: "verified" });
			expect(
				await fixedSiteCronPauseDecision(bucket, site, drill, now),
			).toEqual({
				pause: false,
			});
		},
	);

	it.each([
		["wrong site", { ...control, siteId: "another" }],
		["overlong window", { ...control, expiresAt: "2026-09-29T05:00:00.000Z" }],
		["future start", { ...control, createdAt: "2026-09-29T03:00:00.001Z" }],
		["invalid expiry", { ...control, expiresAt: "not-a-date" }],
	] as const)(
		"keeps cron paused for an invalid control: %s",
		async (_, value) => {
			expect(
				await fixedSiteCronPauseDecision(storage(value), site, drill, now),
			).toEqual({ pause: true, reason: "invalid-control" });
		},
	);

	it.each(["control", "receipt"] as const)(
		"keeps cron paused when the %s read fails",
		async (source) => {
			const bucket = storage();
			const read = source === "control" ? bucket.get : readSiteDrillReceipt;
			read.mockRejectedValueOnce(new Error("storage unavailable"));
			expect(
				await fixedSiteCronPauseDecision(bucket, site, drill, now),
			).toEqual({
				pause: true,
				reason: "invalid-control",
			});
		},
	);
});

const env = workerEnv as unknown as Env;

function database(name: string) {
	return env.DB_DO.get(
		env.DB_DO.idFromName(name),
	) as unknown as DurableObjectStub<EmDashDB>;
}

describe("fixed disposable CMS SQLite proof", () => {
	it("ignores only the drill sentinel in the drill digest, and includes it in recovery", async () => {
		await runInDurableObject(
			database("digest-sentinel"),
			(_, { storage: { sql } }) => {
				sql.exec("CREATE TABLE posts (body BLOB)");
				sql.exec("INSERT INTO posts VALUES (X'0102'), (X'0304')");
				const before = digestCmsSiteSqlite(sql);
				sql.exec("DELETE FROM posts");
				sql.exec("INSERT INTO posts VALUES (X'0304'), (X'0102')");
				expect(digestCmsSiteSqlite(sql)).toBe(before);

				sql.exec("CREATE TABLE _tedix_cms_restore_drill (state TEXT)");
				const recovery = digestCmsRecoverySqlite(sql);
				sql.exec("INSERT INTO _tedix_cms_restore_drill VALUES ('after')");
				expect(digestCmsSiteSqlite(sql)).toBe(before);
				expect(digestCmsRecoverySqlite(sql)).not.toBe(recovery);

				sql.exec("UPDATE posts SET body = X'0103' WHERE body = X'0102'");
				const changedRows = digestCmsSiteSqlite(sql);
				expect(changedRows).not.toBe(before);
				sql.exec("CREATE INDEX posts_body ON posts (body)");
				expect(digestCmsSiteSqlite(sql)).not.toBe(changedRows);
			},
		);
	});

	it("rejects an oversized database without reading it", () => {
		const oversized = { databaseSize: 64 * 1024 * 1024 + 1, exec: vi.fn() };
		expect(() => digestCmsRecoverySqlite(oversized as never)).toThrow(
			"exceeds digest limit: database size",
		);
		expect(oversized.exec).not.toHaveBeenCalled();
	});

	it("stops reading at the row cap without materializing the cursor", () => {
		let yielded = 0;
		const rows = {
			*[Symbol.iterator]() {
				while (yielded < 21_000) yield { id: ++yielded };
			},
		};
		const sql = {
			databaseSize: 1024,
			exec: vi
				.fn()
				.mockReturnValueOnce([
					{
						type: "table",
						name: "posts",
						tbl_name: "posts",
						sql: "CREATE TABLE posts (id INTEGER)",
					},
				])
				.mockReturnValueOnce(rows),
		};
		expect(() => digestCmsSiteSqlite(sql as never)).toThrow(
			"exceeds digest limit: row count",
		);
		expect(yielded).toBe(20_001);
	});

	it("exposes the fixed object's restore proof and rejects another object", async () => {
		await env.RECOVERY_STORAGE.put(
			CMS_SITE_DRILL_CONFIG_KEY,
			JSON.stringify(drill),
		);
		try {
			const fixed = database(slug);
			await runInDurableObject(fixed, (_, { storage: { sql } }) => {
				sql.exec("CREATE TABLE ec_posts (id TEXT, slug TEXT, status TEXT)");
				sql.exec(
					"INSERT INTO ec_posts VALUES ('post-1', 'native-taxonomy-archive-proof', 'published')",
				);
				sql.exec("CREATE TABLE media (storage_key TEXT)");
				sql.exec("INSERT INTO media VALUES ('images/proof.png')");
				sql.exec("CREATE TABLE options (name TEXT, value TEXT, revision TEXT)");
				sql.exec(
					"INSERT INTO options VALUES (?, ?, ?)",
					"system:scheduler:last_completed_at",
					'"2026-09-29T02:50:00.000Z"',
					"revision-1",
				);
			});
			expect(await fixed.readSiteDrillProof()).toMatchObject({
				bookmark: expect.any(String),
				databaseDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
				sentinel: "absent",
				post: { id: "post-1" },
				mediaKeys: ["images/proof.png"],
				schedulerHeartbeatValue: "2026-09-29T02:50:00.000Z",
				schedulerHeartbeatRevision: "revision-1",
			});
			await runInDurableObject(database("another-site"), async (instance) => {
				await expect(instance.readSiteDrillProof()).rejects.toThrow(
					"object identity mismatch",
				);
			});
		} finally {
			await env.RECOVERY_STORAGE.delete(CMS_SITE_DRILL_CONFIG_KEY);
		}
	});

	it("includes the restore proof only in the designated site's recovery bookmark response", async () => {
		const proof = {
			bookmark: "drill-bookmark",
			databaseDigest: "a".repeat(64),
			schedulerHeartbeatValue: "2026-09-29T02:50:00.000Z",
			schedulerHeartbeatRevision: "revision-1",
		};
		const authToken = "internal-secret";
		const url = new URL(
			`https://${slug}.cms.tedix.dev/_tedix/internal/database-runtime/recovery-bookmark`,
		);
		const bundle = { slug, version: 7, etag: "bundle-etag" };
		const args = {
			env: {
				CMS_INTERNAL_AUTH_TOKEN: authToken,
				RECOVERY_STORAGE: storage(drill),
				DB_DO: {
					idFromName: (name: string) => name,
					get: () => ({
						readSiteDrillProof: async () => proof,
						captureRecoveryBookmark: async () => "ordinary-bookmark",
					}),
				},
			} as unknown as Env,
			request: new Request(url, {
				method: "POST",
				headers: { "X-Tedix-CMS-Internal-Auth": authToken },
			}),
			slug,
			url,
			bundle,
			readCurrentBundle: async () => bundle,
		};
		const fixed = await databaseRecoveryBookmarkAdminResponse({
			...args,
			siteId,
		});
		expect(await fixed?.json()).toMatchObject(proof);

		const other = await databaseRecoveryBookmarkAdminResponse({
			...args,
			siteId: "other-site",
		});
		const body = await other?.json();
		expect(body).toMatchObject({ bookmark: "ordinary-bookmark" });
		expect(body).not.toHaveProperty("databaseDigest");
		expect(body).not.toHaveProperty("schedulerHeartbeatValue");
		expect(body).not.toHaveProperty("schedulerHeartbeatRevision");
	});
});
