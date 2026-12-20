import { env } from "cloudflare:workers";
import {
	createExecutionContext,
	waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import {
	claimCmsCaptureCronPause,
	confirmCmsCaptureCronPause,
} from "@tedix/db/queries/cms-restore-fences/capture-cron-pauses";
import {
	runScheduledTenantWithPermit as runScheduledTenant,
	withScheduledCmsRestorePermit as withScheduledPermit,
} from "./scheduled-restore-permits";
import cmsRuntime from "./index";
import { tenantRuntimeEntrypointModule } from "./tenant-bundles";
import { sweepCmsRestorePermitLeases } from "./cms-restore-permit-leases";
import type { WithCmsQueryDb } from "./core-store";
import { PublicRestorePermits } from "./public-restore-permits";
import { runScheduledFanout } from "./scheduled-fanout";

const bindings = env as unknown as {
	PLATFORM_DB: D1Database;
	RECOVERY_STORAGE: R2Bucket;
	LOADER: WorkerLoader;
};
const db = createDbQueryClient(bindings.PLATFORM_DB);
const storage = bindings.RECOVERY_STORAGE;

async function countPermits(siteId: string): Promise<number> {
	const row = await bindings.PLATFORM_DB.prepare(
		"SELECT COUNT(*) AS n FROM cms_restore_permits WHERE site_id = ?",
	)
		.bind(siteId)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

const withDb: WithCmsQueryDb = (run) => run(db);
const leaseContext = {
	withDb,
	waitUntil(_task: Promise<unknown>) {},
	abort: vi.fn(),
};

beforeAll(async () => {
	await bindings.PLATFORM_DB.exec(`
CREATE TABLE IF NOT EXISTS cms_sites (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, status TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS cms_restore_permits (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, slug TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, entered_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP));
CREATE TABLE IF NOT EXISTS cms_restore_fences (site_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS cms_deprovision_operations (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'queued');
CREATE TABLE IF NOT EXISTS cms_capture_cron_pauses (site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, capture_id TEXT NOT NULL, expires_at_unix INTEGER NOT NULL, drained_at_unix INTEGER);
CREATE TABLE IF NOT EXISTS tenant_bundles (id TEXT PRIMARY KEY, slug TEXT, version INTEGER, r2_prefix TEXT, main_module TEXT, etag TEXT, modules_json TEXT, source_revision TEXT, is_active INTEGER, created_at TEXT, deployed_at TEXT, deployed_by TEXT, summary TEXT);
`);
});

async function site() {
	const siteId = crypto.randomUUID();
	const identity = { siteId, slug: `site-${siteId}`, restoreEpoch: 0 };
	await bindings.PLATFORM_DB.prepare(
		"INSERT INTO cms_sites (id, slug, status) VALUES (?, ?, 'active')",
	)
		.bind(siteId, identity.slug)
		.run();
	return identity;
}

async function expirePermits(siteId: string) {
	await bindings.PLATFORM_DB.prepare(
		"UPDATE cms_restore_permits SET entered_at = '2000-01-01' WHERE site_id = ?",
	)
		.bind(siteId)
		.run();
	await sweepCmsRestorePermitLeases(db, true);
}

function withReceiptWrite(
	put: (name: string, value: string) => Promise<R2Object | null>,
) {
	return new Proxy(storage, {
		get(target, property) {
			if (property === "put") return put;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe("scheduled restore permit ownership", () => {
	test("sweeps expired bundle retention permits on the hourly production tick", async () => {
		const { siteId, slug } = await site();
		const permitId = `bundle-retention:${crypto.randomUUID()}`;
		await bindings.PLATFORM_DB.prepare(
			"INSERT INTO cms_restore_permits (id, site_id, slug, kind, entered_at) VALUES (?, ?, ?, 'scheduled', datetime('now', '-2 hours'))",
		)
			.bind(permitId, siteId, slug)
			.run();
		const permit = bindings.PLATFORM_DB.prepare(
			"SELECT id FROM cms_restore_permits WHERE id = ?",
		).bind(permitId);
		const runtimeEnv = {
			...(env as Parameters<typeof cmsRuntime.scheduled>[1]),
			CF_ACCOUNT_ID: "test-account",
			CLOUDFLARE_R2_API_TOKEN: "test-token",
		};

		for (const [minute, expected] of [
			[5, permitId],
			[10, null],
		] as const) {
			const ctx = createExecutionContext();
			await cmsRuntime.scheduled(
				{
					cron: "*/5 * * * *",
					scheduledTime: Date.UTC(2026, 11, 3, 12, minute),
				} as ScheduledController,
				runtimeEnv,
				ctx,
			);
			await waitOnExecutionContext(ctx);
			expect(await permit.first("id")).toBe(expected);
		}
	});

	test("reclaims a lost idle cleanup through the next automatic lease sweep", async () => {
		const identity = await site();
		const pool = new PublicRestorePermits(undefined, {
			now: () => Date.now(),
			schedule: () => new Promise<void>(() => {}),
		});
		const request = pool.forRequest(
			withDb,
			() => {},
			false,
			leaseContext.abort,
		);
		const permit = {
			...identity,
			permitId: crypto.randomUUID(),
			kind: "outer" as const,
		};
		expect(await request.enter(db, permit)).toBe(true);
		await request.leave(db, permit);
		expect(await countPermits(identity.siteId)).toBe(1);
		await expirePermits(identity.siteId);
		expect(await countPermits(identity.siteId)).toBe(0);
	});

	test("releases owner-confirmed completion even when the final RPC response is lost", async () => {
		const identity = await site();
		await expect(
			withScheduledPermit(
				db,
				storage,
				identity,
				async (completed) => {
					await completed();
					throw new Error("final RPC response lost");
				},
				undefined,
				leaseContext,
			),
		).rejects.toThrow("final RPC response lost");
		expect(await countPermits(identity.siteId)).toBe(0);
	});

	test("does not abort the worker when a completion receipt response is lost", async () => {
		const identity = await site();
		const abort = vi.fn();
		const lostResponse = withReceiptWrite(async (name, value) => {
			await storage.put(name, value);
			throw new Error("completion response lost");
		});
		await expect(
			withScheduledPermit(
				db,
				lostResponse,
				identity,
				async () => "done",
				undefined,
				{ ...leaseContext, abort },
			),
		).rejects.toThrow("completion response lost");
		expect(abort).not.toHaveBeenCalled();
	});

	test("allows capture during a running callback without reclaiming it", async () => {
		const identity = await site();
		const started = Promise.withResolvers<void>();
		const pending = Promise.withResolvers<void>();
		const running = withScheduledPermit(
			db,
			storage,
			identity,
			async () => {
				started.resolve();
				await pending.promise;
			},
			undefined,
			leaseContext,
		);
		try {
			await Promise.race([started.promise, running]);
			const capture = { ...identity, captureId: "capture" };
			await claimCmsCaptureCronPause(db, capture);
			expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
			const scheduled = vi.fn();
			expect(
				await runScheduledTenant(
					db,
					storage,
					identity,
					{ ready: async () => {}, scheduled },
					leaseContext,
				),
			).toEqual({ admitted: false });
			expect(scheduled).not.toHaveBeenCalled();
			expect(await countPermits(identity.siteId)).toBe(1);
		} finally {
			pending.resolve();
			await running;
		}
	});

	test("aborts uncertain transport failures and reclaims their expired lease", async () => {
		const identity = await site();
		const abort = vi.fn();
		await expect(
			runScheduledTenant(
				db,
				storage,
				identity,
				{
					ready: async () => {},
					scheduled: async () => {
						throw new Error("RPC disconnected");
					},
				},
				{ ...leaseContext, abort },
			),
		).rejects.toThrow("RPC disconnected");
		expect(abort).toHaveBeenCalledWith(
			expect.objectContaining({ message: "RPC disconnected" }),
		);
		expect(await countPermits(identity.siteId)).toBe(1);
		await expirePermits(identity.siteId);
		expect(await countPermits(identity.siteId)).toBe(0);
	});
});

function tenant(source: string) {
	const worker = bindings.LOADER.get(
		`scheduled-permit-tenant:${crypto.randomUUID()}`,
		() => ({
			compatibilityDate: "2026-05-14",
			mainModule: "entry.mjs",
			modules: {
				"entry.mjs": tenantRuntimeEntrypointModule("./handler.mjs"),
				"handler.mjs": { js: source },
			},
		}),
	);
	const entrypoint = worker.getEntrypoint() as unknown as {
		ready(): Promise<true>;
		scheduled(
			controller: ScheduledController,
			completed: () => Promise<void>,
		): Promise<{ ok: true } | { ok: false; error: string }>;
	};
	return {
		ready: () => entrypoint.ready(),
		scheduled: (completed: () => Promise<void>) =>
			entrypoint.scheduled(
				{
					cron: "* * * * *",
					scheduledTime: Date.now(),
				} as ScheduledController,
				completed,
			),
	};
}

describe("scheduled tenant runs", () => {
	test("holds fanout slots until completion receipts are written", async () => {
		const sites = await Promise.all(Array.from({ length: 5 }, site));
		const releaseReceipts = Promise.withResolvers<void>();
		const allReceiptsStarted = Promise.withResolvers<void>();
		let receiptCount = 0;
		const blockedStorage = withReceiptWrite(async (name, value) => {
			if (++receiptCount === 4) allReceiptsStarted.resolve();
			await releaseReceipts.promise;
			return storage.put(name, value);
		});
		const tailReady = vi.fn(async () => {});
		const errors = vi.fn();
		const fanout = runScheduledFanout(
			sites,
			async (identity, attempted) => {
				const result = await runScheduledTenant(
					db,
					blockedStorage,
					identity,
					{
						ready: identity === sites[4] ? tailReady : async () => {},
						scheduled: async () => attempted(),
					},
					leaseContext,
				);
				return result.admitted ? "succeeded" : "skipped";
			},
			errors,
		);
		try {
			await Promise.race([allReceiptsStarted.promise, fanout]);
			expect(tailReady).not.toHaveBeenCalled();
		} finally {
			releaseReceipts.resolve();
			await fanout;
		}
		expect(tailReady).toHaveBeenCalled();
		expect(errors).not.toHaveBeenCalled();
	});

	test("a bundle that fails to start holds no permit", async () => {
		const identity = await site();
		await expect(
			runScheduledTenant(
				db,
				storage,
				identity,
				tenant(`throw new Error("bundle broken"); export default {};`),
				leaseContext,
			),
		).rejects.toThrow();
		expect(await countPermits(identity.siteId)).toBe(0);
	});

	test("a throwing handler settles through the envelope and releases its permit", async () => {
		const identity = await site();
		await expect(
			runScheduledTenant(
				db,
				storage,
				identity,
				tenant(`export default {
  scheduled() { throw new Error("handler failed"); },
};`),
				leaseContext,
			),
		).resolves.toEqual({
			admitted: true,
			value: { ok: false, error: "Error: handler failed" },
		});
		expect(await countPermits(identity.siteId)).toBe(0);
	});
});
