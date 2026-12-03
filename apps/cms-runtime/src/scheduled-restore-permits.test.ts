import { env } from "cloudflare:workers";
import {
	createExecutionContext,
	waitOnExecutionContext,
} from "cloudflare:test";
import { beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import {
	claimCmsCaptureCronPause,
	countCmsRestorePermitsForSite,
	confirmCmsCaptureCronPause,
	enterCmsRestorePermit,
} from "@tedix/db/queries/cms-restore-fences";
import {
	reconcileScheduledCmsRestorePermits,
	runScheduledTenantWithPermit as runScheduledTenant,
	withScheduledCmsRestorePermit as withScheduledPermit,
} from "./scheduled-restore-permits";
import cmsRuntime, { tenantRuntimeEntrypointModule } from "./index";
import { sweepCmsRestorePermitLeases } from "./cms-restore-permit-leases";
import { PublicRestorePermits } from "./public-restore-permits";
import { runScheduledFanout } from "./scheduled-fanout";

const bindings = env as unknown as {
	PLATFORM_DB: D1Database;
	RECOVERY_STORAGE: R2Bucket;
	LOADER: WorkerLoader;
};
const db = createDbQueryClient(bindings.PLATFORM_DB);
const storage = bindings.RECOVERY_STORAGE;

const leaseContext = { waitUntil(_task: Promise<unknown>) {}, abort: vi.fn() };
function withScheduledCmsRestorePermit<T>(
	db: Parameters<typeof withScheduledPermit>[0],
	storage: R2Bucket,
	identity: Parameters<typeof withScheduledPermit>[2],
	run: (completed: () => Promise<void>) => Promise<T>,
	permitId?: string,
) {
	return withScheduledPermit(
		db,
		storage,
		identity,
		run,
		permitId,
		leaseContext,
	);
}
function runScheduledTenantWithPermit<T>(
	db: Parameters<typeof runScheduledTenant>[0],
	storage: R2Bucket,
	identity: Parameters<typeof runScheduledTenant>[2],
	tenant: {
		ready: () => Promise<unknown>;
		scheduled: (completed: () => Promise<void>) => Promise<T>;
	},
) {
	return runScheduledTenant(db, storage, identity, tenant, leaseContext);
}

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

function loseCompletionResponse() {
	return new Proxy(storage, {
		get(target, property) {
			if (property === "put")
				return async (name: string, value: string) => {
					await target.put(name, value);
					throw new Error("completion response lost");
				};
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
		const request = pool.forRequest(() => {}, false, leaseContext.abort);
		const permit = {
			...identity,
			permitId: crypto.randomUUID(),
			kind: "outer" as const,
		};
		expect(await request.enter(db, permit)).toBe(true);
		await request.leave(db, permit);
		expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(1);
		await bindings.PLATFORM_DB.prepare(
			"UPDATE cms_restore_permits SET entered_at = '2000-01-01' WHERE site_id = ?",
		)
			.bind(identity.siteId)
			.run();
		expect(await sweepCmsRestorePermitLeases(db, true)).toBe(1);
		expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(0);
	});

	test("releases owner-confirmed completion even when the final RPC response is lost", async () => {
		const identity = await site();
		await expect(
			withScheduledCmsRestorePermit(
				db,
				storage,
				identity,
				async (completed) => {
					await completed();
					throw new Error("final RPC response lost");
				},
			),
		).rejects.toThrow("final RPC response lost");
		expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(0);
	});

	test("allows capture before reconciling its completed orphan", async () => {
		const identity = await site();
		await expect(
			withScheduledCmsRestorePermit(
				db,
				loseCompletionResponse(),
				identity,
				async () => "done",
			),
		).rejects.toThrow("completion response lost");
		const capture = { ...identity, captureId: "capture" };
		await claimCmsCaptureCronPause(db, capture);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
		expect(
			await reconcileScheduledCmsRestorePermits(db, storage, identity),
		).toBe(1);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
	});

	test("recovers a completed orphan and leaves active and historical permits fenced", async () => {
		const identity = await site();
		await expect(
			withScheduledCmsRestorePermit(
				db,
				loseCompletionResponse(),
				identity,
				async () => "done",
			),
		).rejects.toThrow("completion response lost");
		await enterCmsRestorePermit(db, {
			...identity,
			permitId: "unknown-owner",
			kind: "scheduled",
		});
		await bindings.PLATFORM_DB.prepare(
			"UPDATE cms_restore_permits SET entered_at = '2000-01-01' WHERE id = 'unknown-owner' AND site_id = ?",
		)
			.bind(identity.siteId)
			.run();
		const capture = { ...identity, captureId: "capture" };
		expect(await claimCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
		expect(
			await reconcileScheduledCmsRestorePermits(db, storage, identity),
		).toBe(1);
		expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(1);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
		expect(
			await reconcileScheduledCmsRestorePermits(db, storage, identity),
		).toBe(0);
	});

	test("tolerates capture reconciliation racing the owner's cleanup", async () => {
		const identity = await site();
		const racingStorage = new Proxy(storage, {
			get(target, property) {
				if (property === "put")
					return async (name: string, value: string) => {
						const result = await target.put(name, value);
						expect(
							await reconcileScheduledCmsRestorePermits(db, storage, identity),
						).toBe(1);
						return result;
					};
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		await expect(
			withScheduledCmsRestorePermit(
				db,
				racingStorage,
				identity,
				async () => "done",
			),
		).resolves.toEqual({ admitted: true, value: "done" });
		expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(0);
	});

	test("releases a confirmed handler failure while preserving its error result", async () => {
		const identity = await site();
		const result = { ok: false, error: "handler failed" };
		await expect(
			withScheduledCmsRestorePermit(db, storage, identity, async () => result),
		).resolves.toEqual({ admitted: true, value: result });
		expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(0);
	});

	test("allows capture during a running callback without reclaiming it", async () => {
		const identity = await site();
		let finish!: () => void;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const running = withScheduledCmsRestorePermit(
			db,
			storage,
			identity,
			async () => {
				entered();
				await pending;
				return "done";
			},
		);
		await started;
		const capture = { ...identity, captureId: "capture" };
		await claimCmsCaptureCronPause(db, capture);
		expect(
			await reconcileScheduledCmsRestorePermits(db, storage, identity),
		).toBe(0);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
		finish();
		await expect(running).resolves.toEqual({ admitted: true, value: "done" });
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
	});

	test("aborts uncertain transport failures and reclaims their expired lease", async () => {
		const identity = await site();
		leaseContext.abort.mockClear();
		await expect(
			withScheduledCmsRestorePermit(db, storage, identity, async () => {
				throw new Error("RPC disconnected");
			}),
		).rejects.toThrow("RPC disconnected");
		expect(leaseContext.abort).toHaveBeenCalledWith(
			expect.objectContaining({ message: "RPC disconnected" }),
		);
		expect(
			await reconcileScheduledCmsRestorePermits(db, storage, identity),
		).toBe(0);
		await claimCmsCaptureCronPause(db, { ...identity, captureId: "capture" });
		const run = vi.fn();
		expect(
			await withScheduledCmsRestorePermit(db, storage, identity, run),
		).toEqual({ admitted: false });
		expect(run).not.toHaveBeenCalled();
		expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(1);
		await bindings.PLATFORM_DB.prepare(
			"UPDATE cms_restore_permits SET entered_at = '2000-01-01' WHERE site_id = ?",
		)
			.bind(identity.siteId)
			.run();
		expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(0);
	});

	test("never releases another kind, epoch, slug or site's permit", async () => {
		for (const changed of [
			{ kind: "nested" },
			{ kind: "outer" },
			{ restoreEpoch: 1 },
			{ slug: "other" },
			{ siteId: "other" },
			{ permitId: "other" },
		]) {
			const identity = await site();
			await expect(
				withScheduledCmsRestorePermit(
					db,
					loseCompletionResponse(),
					identity,
					async () => {},
				),
			).rejects.toThrow();
			const page = await storage.list({
				prefix: `scheduled-permits/${identity.siteId}/`,
			});
			const object = await storage.get(page.objects[0]!.key);
			const receipt = await object!.json<Record<string, unknown>>();
			await storage.put(
				page.objects[0]!.key,
				JSON.stringify({ ...receipt, ...changed }),
			);
			const reconciliation = reconcileScheduledCmsRestorePermits(
				db,
				storage,
				identity,
			);
			if ("restoreEpoch" in changed)
				await expect(reconciliation).resolves.toBe(0);
			else await expect(reconciliation).rejects.toThrow("completion invalid");
			expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(1);
		}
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
	test("holds fanout slots through receipts and retains an unknown handler's permit", async () => {
		const sites = await Promise.all(Array.from({ length: 6 }, site));
		const receipts = Array.from({ length: 4 }, () =>
			Promise.withResolvers<void>(),
		);
		const allReceiptsStarted = Promise.withResolvers<void>();
		const tailCompleted = Promise.withResolvers<void>();
		let receiptCount = 0;
		const blockedStorage = new Proxy(storage, {
			get(target, property) {
				if (property === "put")
					return async (name: string, value: string) => {
						const index = sites.findIndex((identity) =>
							name.includes(identity.siteId),
						);
						if (index < 4) {
							if (++receiptCount === 4) allReceiptsStarted.resolve();
							await receipts[index]!.promise;
						}
						return target.put(name, value);
					};
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const started: number[] = [];
		const errors = vi.fn();
		const fanout = runScheduledFanout(
			sites,
			async (identity, attempted) => {
				const index = sites.indexOf(identity);
				const result = await runScheduledTenant(
					db,
					blockedStorage,
					identity,
					{
						ready: async () => {
							expect(
								await countCmsRestorePermitsForSite(db, identity.siteId),
							).toBe(0);
						},
						scheduled: async () => {
							started.push(index);
							attempted();
							if (index === 4) throw new Error("RPC response lost");
							return "done";
						},
					},
					leaseContext,
				);
				if (index === 5) tailCompleted.resolve();
				return result.admitted ? "succeeded" : "skipped";
			},
			errors,
		);
		await allReceiptsStarted.promise;
		expect([...started].sort()).toEqual([0, 1, 2, 3]);
		for (const identity of sites.slice(0, 4)) {
			expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(1);
		}
		receipts[0]!.resolve();
		await tailCompleted.promise;
		expect(await countCmsRestorePermitsForSite(db, sites[0]!.siteId)).toBe(0);
		expect(await countCmsRestorePermitsForSite(db, sites[4]!.siteId)).toBe(1);
		expect(
			await reconcileScheduledCmsRestorePermits(db, storage, sites[4]!),
		).toBe(0);
		for (const receipt of receipts.slice(1)) receipt.resolve();
		expect(await fanout).toEqual({
			attempted: 6,
			succeeded: 5,
			skipped: 0,
			failed: 1,
		});
		expect(errors).toHaveBeenCalledExactlyOnceWith(sites[4], expect.any(Error));
		for (const identity of sites.filter((_, index) => index !== 4)) {
			expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(0);
		}
	});

	test("a bundle that fails to start holds no permit and never blocks capture", async () => {
		const identity = await site();
		await expect(
			runScheduledTenantWithPermit(
				db,
				storage,
				identity,
				tenant(`throw new Error("bundle broken"); export default {};`),
			),
		).rejects.toThrow();
		expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(0);
		const capture = { ...identity, captureId: "capture" };
		expect(await claimCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
	});

	test("never starts the handler when the isolate is not ready", async () => {
		const identity = await site();
		const scheduled = vi.fn();
		await expect(
			runScheduledTenantWithPermit(db, storage, identity, {
				ready: async () => {
					throw new Error("loader factory failed");
				},
				scheduled,
			}),
		).rejects.toThrow("loader factory failed");
		expect(scheduled).not.toHaveBeenCalled();
		expect(await countCmsRestorePermitsForSite(db, identity.siteId)).toBe(0);
	});

	test("a throwing handler settles through the envelope and releases its permit", async () => {
		const identity = await site();
		await expect(
			runScheduledTenantWithPermit(
				db,
				storage,
				identity,
				tenant(`export default {
  scheduled() { throw new Error("handler failed"); },
};`),
			),
		).resolves.toEqual({
			admitted: true,
			value: { ok: false, error: "Error: handler failed" },
		});
		const capture = { ...identity, captureId: "capture" };
		expect(await claimCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
	});

	test("allows capture when the handler RPC itself is lost", async () => {
		const identity = await site();
		const started = tenant(`export default { scheduled() {} };`);
		await expect(
			runScheduledTenantWithPermit(db, storage, identity, {
				ready: started.ready,
				scheduled: async () => {
					throw new Error("tenant isolate exceeded its CPU limit");
				},
			}),
		).rejects.toThrow("CPU limit");
		expect(
			await reconcileScheduledCmsRestorePermits(db, storage, identity),
		).toBe(0);
		const capture = { ...identity, captureId: "capture" };
		expect(await claimCmsCaptureCronPause(db, capture)).toBe(true);
		expect(await confirmCmsCaptureCronPause(db, capture)).toBe(true);
	});
});
