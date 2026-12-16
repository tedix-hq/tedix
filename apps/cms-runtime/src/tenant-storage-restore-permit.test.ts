import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
	beforeAll,
	afterEach,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import {
	closeCmsRestoreFence,
	getCmsRestoreEpoch,
	getCmsRestoreFenceState,
	releaseCmsRestoreFence,
	reconcileCmsRestoreOuterPermits,
} from "@tedix/db/queries/cms-restore-fences";

import { EmDashDB, type EmDashDBStub } from "./emdash-db";
import { publishedFallback } from "./published-fallback";
import { TenantEmDashDB, TenantR2, TenantSession } from "./tenant-storage";
import {
	CmsRestoreFenceUnavailableError,
	leasedCmsRestorePermitQueries,
	withCmsRestoreResponsePermit,
} from "./tenant-restore-fence";
import { PublicRestorePermits } from "./public-restore-permits";
import { sweepCmsRestorePermitLeases } from "./cms-restore-permit-leases";
import { cachedTenantPage, pageCacheEntry } from "./tenant-page-cache";
import {
	NATIVE_PAGE_HEADER,
	PAGE_REVISION_HEADER,
	nativePageBucket,
	type PageCacheRevisions,
} from "./native-page-cache";

const platformD1 = (env as unknown as { PLATFORM_DB: D1Database }).PLATFORM_DB;

async function countPermits(siteId: string): Promise<number> {
	const row = await platformD1
		.prepare("SELECT COUNT(*) AS n FROM cms_restore_permits WHERE site_id = ?")
		.bind(siteId)
		.first<{ n: number }>();
	return row?.n ?? 0;
}
const db = createDbQueryClient(platformD1);

beforeAll(async () => {
	await platformD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_sites (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, status TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0, config TEXT)",
		)
		.run();
	await platformD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_restore_fences (site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, generation TEXT NOT NULL, capture_id TEXT NOT NULL, restore_epoch INTEGER, closed_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))",
		)
		.run();
	await platformD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_deprovision_operations (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'queued')",
		)
		.run();
	await platformD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_restore_permits (id TEXT PRIMARY KEY, site_id TEXT NOT NULL, slug TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, entered_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))",
		)
		.run();
	await platformD1
		.prepare(
			"CREATE TABLE IF NOT EXISTS cms_capture_cron_pauses (site_id TEXT PRIMARY KEY, slug TEXT NOT NULL, capture_id TEXT NOT NULL, expires_at_unix INTEGER NOT NULL, drained_at_unix INTEGER)",
		)
		.run();
});

let now = 0;
const cleanups: Array<() => Promise<void>> = [];
function clockFor(coordinator: DurableObjectStub<EmDashDB>) {
	return {
		now: () => now,
		schedule: (task: () => Promise<void>, delayMs: number) =>
			new Promise<void>((resolve, reject) => {
				const expiresAt = now + delayMs;
				cleanups.push(async () => {
					if (now < expiresAt) throw new Error("reservation has not expired");
					// Resolve waitUntil's promise in the object that created it.
					await runInDurableObject(coordinator, async () => {
						try {
							await task();
							resolve();
						} catch (error) {
							reject(error);
							throw error;
						}
					});
				});
			}),
	};
}
async function reservationExpiry() {
	now += 10_100;
	for (const cleanup of cleanups.splice(0)) await cleanup();
}
afterEach(async () => {
	await reservationExpiry();
	vi.unstubAllGlobals();
}, 20_000);

async function site() {
	const id = crypto.randomUUID();
	const identity = { siteId: id, slug: `tenant-${id}`, restoreEpoch: 0 };
	await platformD1
		.prepare("INSERT INTO cms_sites (id, slug, status) VALUES (?, ?, 'active')")
		.bind(id, identity.slug)
		.run();
	const namespace = (
		env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
	).DB_DO;
	const coordinator = namespace.get(namespace.idFromName(identity.slug));
	await runInDurableObject(coordinator, (instance) => {
		Object.assign(instance, {
			databasePermits: new PublicRestorePermits(
				undefined,
				clockFor(coordinator),
			),
		});
	});
	await coordinator.query(
		"CREATE TABLE content (id INTEGER PRIMARY KEY, title TEXT)",
	);
	return identity;
}

function tenantDb(
	identity: { siteId: string; slug: string; restoreEpoch: number },
	stub: Record<string, unknown>,
): TenantEmDashDB {
	const namespace = (
		env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
	).DB_DO;
	const coordinator = namespace.get(namespace.idFromName(identity.slug));
	const combined = {
		...stub,
		executeCollectionDeletionGuardWithRestorePermit: async (
			...args: Parameters<
				EmDashDB["executeCollectionDeletionGuardWithRestorePermit"]
			>
		) => {
			const guard = stub.executeCollectionDeletionGuard;
			if (typeof guard !== "function")
				return coordinator.executeCollectionDeletionGuardWithRestorePermit(
					...args,
				);
			let result;
			await coordinator.runWithRestorePermit(args[0], async () => {
				result = await guard(args[1]);
			});
			return result;
		},
		queryWithRestorePermit: (
			...args: Parameters<EmDashDB["queryWithRestorePermit"]>
		) => {
			return coordinator.queryWithRestorePermit(...args);
		},
		batchQueryWithRestorePermit: (
			...args: Parameters<EmDashDB["batchQueryWithRestorePermit"]>
		) => {
			return coordinator.batchQueryWithRestorePermit(...args);
		},
		runWithRestorePermit: (
			...args: Parameters<EmDashDB["runWithRestorePermit"]>
		) => {
			return coordinator.runWithRestorePermit(...args);
		},
	};
	return Object.assign(Object.create(TenantEmDashDB.prototype), {
		ctx: {
			props: { name: identity.slug, ...identity },
		},
		env: {
			PLATFORM_DB: platformD1,
			DB_DO: { idFromName: (name: string) => name, get: () => combined },
		},
	}) as TenantEmDashDB;
}

function coordinators(): DurableObjectNamespace {
	return (env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }).DB_DO;
}

async function permitIds(siteId: string): Promise<string[]> {
	const rows = await platformD1
		.prepare("SELECT id FROM cms_restore_permits WHERE site_id = ?")
		.bind(siteId)
		.all<{ id: string }>();
	return rows.results.map((row) => row.id);
}

function tenantR2(identity: {
	siteId: string;
	slug: string;
	restoreEpoch: number;
}): TenantR2 {
	return Object.assign(Object.create(TenantR2.prototype), {
		ctx: {
			props: {
				...identity,
				accountId: "account",
				bucketName: "media",
				token: "test-token",
			},
		},
		env: { DB_DO: coordinators() },
	}) as TenantR2;
}

function tenantSession(
	identity: { siteId: string; slug: string; restoreEpoch: number },
	storage: Record<string, unknown>,
): TenantSession {
	return Object.assign(Object.create(TenantSession.prototype), {
		ctx: { props: identity },
		env: { DB_DO: coordinators(), SESSION: storage },
	}) as TenantSession;
}

test("renews a live outer stream, then sweeps its abandoned pull without opening a live fence", async () => {
	const identity = await site();
	const abort = vi.fn();
	let source!: ReadableStreamDefaultController<Uint8Array>;
	const tasks: Promise<unknown>[] = [];
	vi.useFakeTimers();
	try {
		const result = await withCmsRestoreResponsePermit(
			db,
			identity,
			async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							source = controller;
						},
					}),
					{
						headers: { "Content-Type": "text/event-stream" },
					},
				),
			leasedCmsRestorePermitQueries({
				waitUntil: (task) => tasks.push(task),
				abort,
			}),
		);
		if (!result.admitted) throw new Error("expected admission");
		expect(await permitIds(identity.siteId)).toEqual([]);
		const reader = result.value.body!.getReader();
		const pending = reader.read();
		await vi.waitFor(async () =>
			expect(await permitIds(identity.siteId)).toHaveLength(1),
		);
		expect((await permitIds(identity.siteId))[0]).toMatch(/^lease:v1:runtime:/);
		await platformD1
			.prepare(
				"UPDATE cms_restore_permits SET entered_at = datetime('now', '-110 seconds') WHERE site_id = ?",
			)
			.bind(identity.siteId)
			.run();
		await vi.advanceTimersByTimeAsync(20_000);
		const row = await platformD1
			.prepare(
				"SELECT entered_at > datetime('now', '-10 seconds') AS renewed FROM cms_restore_permits WHERE site_id = ?",
			)
			.bind(identity.siteId)
			.first<{ renewed: number }>();
		expect(row?.renewed).toBe(1);
		expect(abort).not.toHaveBeenCalled();
		const fence = { ...identity, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		expect(await reconcileCmsRestoreOuterPermits(db, fence)).toBe(0);
		expect(await sweepCmsRestorePermitLeases(db, true)).toBe(0);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(false);

		// Simulate losing the isolate: neither renewal nor finally can run.
		vi.clearAllTimers();
		await platformD1
			.prepare(
				"UPDATE cms_restore_permits SET entered_at = datetime('now', '-121 seconds') WHERE site_id = ?",
			)
			.bind(identity.siteId)
			.run();
		expect(await sweepCmsRestorePermitLeases(db, true)).toBe(1);
		expect(await permitIds(identity.siteId)).toEqual([]);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
		const rejected = expect(pending).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		source.enqueue(new Uint8Array([1]));
		await rejected;
		await Promise.all(tasks);
	} finally {
		vi.useRealTimers();
	}
});

describe("nested tenant storage restore permits", () => {
	test.each(["restore", "unpublish"])(
		"%s retires saved pages and rejects a delayed save from the old generation",
		async (operation) => {
			const identity = await site();
			const fallback = publishedFallback(env as never, identity.slug);
			const ticket = await fallback.publishedFallback(identity.slug, {
				action: "ticket",
			});
			const save = {
				action: "save" as const,
				key: "/",
				generation: ticket.generation!,
				page: {
					body: new TextEncoder().encode("published").buffer,
					headers: [["content-type", "text/html"]] as [string, string][],
				},
			};
			await fallback.publishedFallback(identity.slug, save);
			expect(
				(
					await fallback.publishedFallback(identity.slug, {
						action: "read",
						key: "/",
					})
				).page,
			).toBeDefined();
			const coordinator = coordinators().get(
				coordinators().idFromName(identity.slug),
			) as unknown as EmDashDB;
			if (operation === "restore") {
				const fence = {
					...identity,
					generation: "fallback-test",
					captureId: "capture",
				};
				expect(await coordinator.closeCmsSiteRestoreFence(fence)).toBe(true);
				await fallback.publishedFallback(identity.slug, save);
				expect(
					(
						await fallback.publishedFallback(identity.slug, {
							action: "read",
							key: "/",
						})
					).page,
				).toBeUndefined();
				expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
				await fallback.publishedFallback(identity.slug, {
					action: "unblock",
					token: "restore:fallback-test",
				});
			} else {
				await coordinator.queryWithRestorePermit(
					identity,
					"DELETE FROM content",
				);
			}
			await fallback.publishedFallback(identity.slug, save);
			expect(
				(
					await fallback.publishedFallback(identity.slug, {
						action: "read",
						key: "/",
					})
				).page,
			).toBeUndefined();
			const fresh = await fallback.publishedFallback(identity.slug, {
				action: "ticket",
			});
			await fallback.publishedFallback(identity.slug, {
				...save,
				generation: fresh.generation!,
			});
			expect(
				(
					await fallback.publishedFallback(identity.slug, {
						action: "read",
						key: "/",
					})
				).page,
			).toBeDefined();
		},
	);

	test("epoch close waits for actual delayed writes, ignores orphan rows, and refuses later writes", async () => {
		const identity = await site();
		const coordinator = coordinators().get(
			coordinators().idFromName(identity.slug),
		) as unknown as EmDashDBStub;
		await platformD1
			.prepare(
				"INSERT INTO cms_restore_permits (id, site_id, slug, kind) VALUES (?, ?, ?, 'scheduled')",
			)
			.bind(crypto.randomUUID(), identity.siteId, identity.slug)
			.run();
		let entered!: () => void;
		let resume!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const delayed = new Promise<void>((resolve) => {
			resume = resolve;
		});
		const write = vi.fn();
		const active = (async () =>
			await coordinator.runWithRestorePermit(identity, async () => {
				entered();
				await delayed;
				write();
			}))();
		await started;
		const fence = {
			...identity,
			generation: "coordinated",
			captureId: "capture",
		};
		let closed = false;
		const closing = (async () => {
			const result = await coordinator.closeCmsSiteRestoreFence(fence);
			closed = true;
			return result;
		})();
		const lateWrite = vi.fn();
		try {
			// This refusal also observes that the close request reached the object.
			await expect(
				tenantSession(identity, { put: lateWrite }).put("late", "value"),
			).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
			expect(lateWrite).not.toHaveBeenCalled();
			expect(closed).toBe(false);
			expect(await getCmsRestoreEpoch(db, identity)).toBe(0);
			resume();
			await active;
			expect(write).toHaveBeenCalledOnce();
			expect(await closing).toBe(true);
			expect(await getCmsRestoreEpoch(db, identity)).toBe(1);
			// The orphan and idle shared row remain: neither participates in close.
			expect(await countPermits(identity.siteId)).toBe(2);
			await expect(
				tenantSession(identity, { put: lateWrite }).put("stale", "value"),
			).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
			expect(lateWrite).not.toHaveBeenCalled();
		} finally {
			resume();
			await active;
			await closing;
		}
	});

	test("shares SQL reads as nested claims that restore reconciliation cannot reclaim", async () => {
		const identity = await site();
		const query = vi.fn().mockResolvedValue({ rows: [] });
		const entrypoint = tenantDb(identity, { query });
		for (let i = 0; i < 100; i++)
			await tenantDb(identity, { query }).query("SELECT 1");
		const permits = await platformD1
			.prepare(
				"SELECT kind, COUNT(*) AS n FROM cms_restore_permits WHERE site_id = ? GROUP BY kind",
			)
			.bind(identity.siteId)
			.all();
		expect(permits.results).toEqual([{ kind: "nested", n: 1 }]);
		const fence = {
			...identity,
			generation: "shared-read",
			captureId: "read-capture",
		};
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		expect(await reconcileCmsRestoreOuterPermits(db, fence)).toBe(0);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(false);
		// The live row still admits borrowers without a ledger read; the close
		// waits for it to expire instead.
		await expect(entrypoint.query("SELECT 1")).resolves.toMatchObject({
			rows: [{ "1": 1 }],
		});
		await reservationExpiry();
		await expect(entrypoint.query("SELECT 1")).rejects.toThrow(
			"fence unavailable",
		);
		expect(query).not.toHaveBeenCalled();
		expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
	}, 20_000);

	test("shares SQL admission across mutations, bursts and batches without sharing the mutations", async () => {
		{
			const identity = await site();
			const entrypoint = tenantDb(identity, {});
			for (let i = 0; i < 100; i++)
				await entrypoint.query(
					"INSERT INTO content (id, title) VALUES (?, ?)",
					[i, "original"],
				);
			expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
			await expect(
				entrypoint.query("SELECT COUNT(*) AS n FROM content"),
			).resolves.toMatchObject({ rows: [{ n: 100 }] });
			const fence = {
				...identity,
				generation: "writes",
				captureId: "writes-capture",
			};
			expect(await closeCmsRestoreFence(db, fence)).toBe(true);
			// The reservation is still warm: no clock advance is needed to reject writes.
			await expect(
				entrypoint.query("UPDATE content SET title = 'stale'"),
			).rejects.toThrow("fence unavailable");
			await expect(
				entrypoint.batchQuery([
					{ sql: "SELECT 1" },
					{ sql: "DELETE FROM content" },
				]),
			).rejects.toThrow("fence unavailable");
			expect(await reconcileCmsRestoreOuterPermits(db, fence)).toBe(0);
			expect(await releaseCmsRestoreFence(db, fence)).toBe(false);
			await reservationExpiry();
			expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
			await expect(
				entrypoint.query("UPDATE content SET title = 'closed'"),
			).rejects.toThrow("fence unavailable");
			const namespace = (
				env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
			).DB_DO;
			await expect(
				namespace
					.get(namespace.idFromName(identity.slug))
					.query("SELECT COUNT(*) AS n FROM content WHERE title = 'original'"),
			).resolves.toMatchObject({ rows: [{ n: 100 }] });
		}
		{
			const identity = await site();
			await Promise.all(
				Array.from({ length: 100 }, (_, i) =>
					tenantDb(identity, {}).query(
						"INSERT INTO content (id, title) VALUES (?, ?)",
						[i, "burst"],
					),
				),
			);
			expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
			await expect(
				tenantDb(identity, {}).query("SELECT COUNT(*) AS n FROM content"),
			).resolves.toMatchObject({ rows: [{ n: 100 }] });
		}
		{
			const identity = await site();
			const batchQuery = vi.fn().mockResolvedValue([]);
			const entrypoint = tenantDb(identity, { batchQuery });
			await entrypoint.batchQuery([{ sql: "SELECT 1" }]);
			await entrypoint.batchQuery([{ sql: "SELECT 2" }]);
			expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
			await entrypoint.batchQuery([
				{ sql: "SELECT 1" },
				{ sql: "INSERT INTO content (id, title) VALUES (1, 'batch')" },
			]);
			expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
			await expect(
				entrypoint.query("SELECT title FROM content"),
			).resolves.toMatchObject({ rows: [{ title: "batch" }] });
			expect(batchQuery).not.toHaveBeenCalled();
		}
	});

	test("coordinator rejects a mismatched site before admission", async () => {
		const identity = await site();
		const namespace = (
			env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
		).DB_DO;
		const coordinator = namespace.get(namespace.idFromName(identity.slug));
		const error = await runInDurableObject(
			coordinator,
			async (instance: EmDashDB) => {
				try {
					await instance.queryWithRestorePermit(
						{ ...identity, slug: "another-site" },
						"INSERT INTO content (id) VALUES (1)",
					);
					return null;
				} catch (error) {
					return error instanceof Error ? error.message : String(error);
				}
			},
		);
		expect(error).toBe("CMS restore fence unavailable");
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(0);
		await expect(
			coordinator.query("SELECT COUNT(*) AS n FROM content"),
		).resolves.toMatchObject({ rows: [{ n: 0 }] });
	});

	test("a close drains an in-flight guarded DB operation and denies the next one", async () => {
		const identity = await site();
		let finish!: (value: { outcome: "fenced" }) => void;
		const executeCollectionDeletionGuard = vi.fn().mockImplementationOnce(
			() =>
				new Promise<{ outcome: "fenced" }>((resolve) => {
					finish = resolve;
				}),
		);
		const entrypoint = tenantDb(identity, { executeCollectionDeletionGuard });
		const input = {
			action: "fence" as const,
			collectionId: "id",
			collectionSlug: "content",
			leaseToken: "lease",
			forceDelete: false,
		};
		const pending = entrypoint.executeCollectionDeletionGuard(input);
		await vi.waitFor(() =>
			expect(executeCollectionDeletionGuard).toHaveBeenCalledOnce(),
		);
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
		const fence = { ...identity, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(false);
		await reservationExpiry();
		// The expired reservation no longer admits; the running borrower keeps the row.
		await expect(
			entrypoint.executeCollectionDeletionGuard(input),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		expect(executeCollectionDeletionGuard).toHaveBeenCalledTimes(1);
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(false);
		finish({ outcome: "fenced" });
		await expect(pending).resolves.toEqual({ outcome: "fenced" });
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(0);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
		await expect(entrypoint.query("SELECT 1")).rejects.toThrow(
			"fence unavailable",
		);
		const currentEpoch = await getCmsRestoreEpoch(db, identity);
		expect(currentEpoch).toBe(1);
		await expect(
			tenantDb({ ...identity, restoreEpoch: currentEpoch! }, {}).query(
				"SELECT 1",
			),
		).resolves.toMatchObject({ rows: [{ "1": 1 }] });
	}, 20_000);

	test("warm and cold closed sites deny every DB, R2, and session mutation before dispatch", async () => {
		{
			const identity = await site();
			await tenantDb(identity, {}).query("SELECT 1");
			const fetch = vi.fn();
			vi.stubGlobal("fetch", fetch);
			const put = vi.fn();
			const remove = vi.fn();
			const media = tenantR2(identity);
			const session = tenantSession(identity, { put, delete: remove });
			const fence = { ...identity, generation: "warm", captureId: "warm" };
			expect(await closeCmsRestoreFence(db, fence)).toBe(true);
			expect(await getCmsRestoreEpoch(db, identity)).toBe(1);
			const coordinator = coordinators().get(
				coordinators().idFromName(identity.slug),
			) as unknown as EmDashDBStub;
			const guard = async () =>
				await coordinator.executeCollectionDeletionGuardWithRestorePermit(
					identity,
					{
						action: "fence",
						collectionId: "content",
						collectionSlug: "content",
						leaseToken: "lease",
						forceDelete: false,
					},
				);
			await expect(guard()).rejects.toThrow("CMS restore fence unavailable");
			await expect(media.put("key", "stale")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			await expect(media.delete("key")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			await expect(session.put("key", "stale")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			await expect(session.delete("key")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			expect(fetch).not.toHaveBeenCalled();
			expect(put).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
			expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
		}
		{
			const identity = await site();
			const query = vi.fn().mockResolvedValue({ rows: [] });
			const batchQuery = vi.fn().mockResolvedValue([]);
			const executeCollectionDeletionGuard = vi.fn().mockResolvedValue({
				outcome: "fenced",
			});
			const database = tenantDb(identity, {
				query,
				batchQuery,
				executeCollectionDeletionGuard,
			});
			const fetch = vi.fn();
			vi.stubGlobal("fetch", fetch);
			const media = tenantR2(identity);
			const put = vi.fn();
			const remove = vi.fn();
			const session = tenantSession(identity, { put, delete: remove });
			const fence = { ...identity, generation: "g1", captureId: "c1" };
			expect(await closeCmsRestoreFence(db, fence)).toBe(true);
			await expect(database.query("SELECT 1")).rejects.toThrow(
				"fence unavailable",
			);
			await expect(database.batchQuery([{ sql: "SELECT 1" }])).rejects.toThrow(
				"fence unavailable",
			);
			await expect(
				database.executeCollectionDeletionGuard({
					action: "fence",
					collectionId: "id",
					collectionSlug: "content",
					leaseToken: "lease",
					forceDelete: false,
				}),
			).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
			await expect(media.put("media/key", "value")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			await expect(media.delete("media/key")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			await expect(session.put("key", "value")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			await expect(session.delete("key")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			expect(query).not.toHaveBeenCalled();
			expect(batchQuery).not.toHaveBeenCalled();
			expect(executeCollectionDeletionGuard).not.toHaveBeenCalled();
			expect(fetch).not.toHaveBeenCalled();
			expect(put).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
			expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
		}
	});

	test("releases a failed SQL reservation after expiry and leaves another site usable", async () => {
		const closedSite = await site();
		const openSite = await site();
		const fence = { ...closedSite, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		await expect(
			tenantDb(openSite, {}).query("INSERT INTO missing_table VALUES (1)"),
		).rejects.toThrow("no such table");
		expect((await getCmsRestoreFenceState(db, openSite)).inFlight).toBe(1);
		const put = vi.fn();
		await tenantSession(openSite, { put }).put("key", "value");
		expect(put).toHaveBeenCalledWith(
			`${openSite.slug}:key`,
			"value",
			undefined,
		);
		await reservationExpiry();
		expect((await getCmsRestoreFenceState(db, openSite)).inFlight).toBe(0);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
	}, 20_000);

	test("a coordinator failure cannot dispatch a storage write", async () => {
		const identity = await site();
		const brokenCoordinator = {
			idFromName: (name: string) => name,
			get: () => ({
				runWithRestorePermit: async () => {
					throw new Error("D1 unavailable");
				},
			}),
		};
		const put = vi.fn();
		const session = Object.assign(Object.create(TenantSession.prototype), {
			ctx: { props: identity },
			env: { DB_DO: brokenCoordinator, SESSION: { put } },
		}) as TenantSession;
		await expect(session.put("key", "value")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		expect(put).not.toHaveBeenCalled();
	});

	test("holds a streamed R2 PUT through its post-write metadata read", async () => {
		const identity = await site();
		let finishPut!: () => void;
		let finishHead!: () => void;
		const fetch = vi.fn(async (_url: string, init: RequestInit) => {
			if (init.method === "PUT") {
				await new Response(init.body).arrayBuffer();
				await new Promise<void>((resolve) => {
					finishPut = resolve;
				});
				return new Response(null, { status: 200 });
			}
			await new Promise<void>((resolve) => {
				finishHead = resolve;
			});
			return Response.json({
				result: [{ key: "media/key", size: 3, etag: "hash" }],
			});
		});
		vi.stubGlobal("fetch", fetch);
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2, 3]));
				controller.close();
			},
		});
		const pending = tenantR2(identity).put("media/key", stream);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
		finishPut();
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
		finishHead();
		expect(await pending).toEqual({ httpEtag: '"hash"', size: 3 });
		await reservationExpiry();
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(0);
	}, 20_000);

	test("100 storage writes and egress-style calls share one permit row", async () => {
		const identity = await site();
		const put = vi.fn();
		const remove = vi.fn();
		const session = tenantSession(identity, { put, delete: remove });
		await session.put("key", "value");
		const [first] = await permitIds(identity.siteId);
		expect(first).toBeDefined();
		await Promise.all(
			Array.from({ length: 99 }, (_, i) =>
				i % 2 ? session.put(`key-${i}`, "value") : session.delete(`key-${i}`),
			),
		);
		expect(put.mock.calls.length + remove.mock.calls.length).toBe(100);
		// Exact permits would have inserted and deleted 100 rows with random ids.
		expect(await permitIds(identity.siteId)).toEqual([first]);
		await reservationExpiry();
		expect(await permitIds(identity.siteId)).toEqual([]);
	}, 20_000);

	test("a restore retains every active borrower and immediately refuses new writes", async () => {
		const identity = await site();
		const finishers: Array<() => void> = [];
		const put = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					finishers.push(resolve);
				}),
		);
		const session = tenantSession(identity, { put });
		const first = session.put("one", "value");
		await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
		const second = session.put("two", "value");
		await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2));
		expect(await permitIds(identity.siteId)).toHaveLength(1);

		const third = session.put("three", "value");
		await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(3));
		const fence = { ...identity, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		expect(await reconcileCmsRestoreOuterPermits(db, fence)).toBe(0);
		await expect(session.put("closed", "value")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		expect(put).toHaveBeenCalledTimes(3);
		expect(await permitIds(identity.siteId)).toHaveLength(1);

		finishers[0]!();
		await first;
		await reservationExpiry();
		await expect(session.put("late", "value")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		await expect(tenantR2(identity).delete("media/key")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		expect(put).toHaveBeenCalledTimes(3);
		// Two borrowers still run: the row outlives the reuse window.
		expect(await countPermits(identity.siteId)).toBe(1);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(false);
		finishers[2]!();
		await third;
		expect(await countPermits(identity.siteId)).toBe(1);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(false);
		finishers[1]!();
		await second;
		expect(await countPermits(identity.siteId)).toBe(0);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
		// The rotated epoch admits only callers pinned to the new epoch.
		await expect(session.put("stale", "value")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		const next = tenantSession({ ...identity, restoreEpoch: 1 }, { put });
		finishers.length = 0;
		const fresh = next.put("fresh", "value");
		await vi.waitFor(() => expect(finishers).toHaveLength(1));
		finishers[0]!();
		await fresh;
	}, 30_000);

	test.each(["pause", "deprovision"] as const)(
		"%s immediately refuses new writes and retains a live shared row",
		async (operation) => {
			const identity = await site();
			let finish!: () => void;
			const put = vi.fn(
				() =>
					new Promise<void>((resolve) => {
						finish = resolve;
					}),
			);
			const session = tenantSession(identity, { put });
			const pending = session.put("one", "value");
			await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
			if (operation === "pause")
				await platformD1
					.prepare("UPDATE cms_sites SET status = 'paused' WHERE id = ?")
					.bind(identity.siteId)
					.run();
			else
				await platformD1
					.prepare("INSERT INTO cms_deprovision_operations (id) VALUES (?)")
					.bind(identity.siteId)
					.run();
			await expect(session.put("late", "value")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			await reservationExpiry();
			await expect(session.put("expired", "value")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			expect(put).toHaveBeenCalledTimes(1);
			expect(await countPermits(identity.siteId)).toBe(1);
			finish();
			await pending;
			expect(await countPermits(identity.siteId)).toBe(0);
		},
		30_000,
	);
});

test("buffered pages do not rotate revisions for zero-row tenant maintenance", async () => {
	const identity = await site();
	const namespace = (
		env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
	).DB_DO;
	const coordinator = namespace.get(namespace.idFromName(identity.slug));
	const tasks: Promise<unknown>[] = [];
	const counts = await runInDurableObject(
		coordinator,
		async (instance: EmDashDB) => {
			const platform = (
				Reflect.get(instance, "env") as { PLATFORM_DB: D1Database }
			).PLATFORM_DB;
			const statements: string[] = [];
			const originalPrepare = platform.prepare.bind(platform);
			const spy = vi.spyOn(platform, "prepare").mockImplementation((sql) => {
				statements.push(sql);
				return originalPrepare(sql);
			});
			const outer = new PublicRestorePermits(undefined, clockFor(coordinator));
			try {
				for (let page = 0; page < 10; page++) {
					const response = await withCmsRestoreResponsePermit(
						createDbQueryClient(platform),
						identity,
						async () => {
							await instance.queryWithRestorePermit(
								identity,
								"SELECT * FROM content",
							);
							await instance.queryWithRestorePermit(
								identity,
								"DELETE FROM content WHERE id = -1",
							);
							return new Response("page", {
								headers: { "Content-Type": "text/html" },
							});
						},
						outer.forRequest((task) => tasks.push(task)),
					);
					if (!response.admitted) throw new Error("expected page admission");
					expect(await response.value.text()).toBe("page");
				}
				return {
					queries: statements.length,
					revisions: statements.filter((sql) =>
						/^update "cms_sites" set "config"/i.test(sql),
					).length,
					writeChecks: statements.filter((sql) =>
						/^update "cms_sites" set "restore_epoch"/i.test(sql),
					).length,
				};
			} finally {
				spy.mockRestore();
			}
		},
	);
	await reservationExpiry();
	await Promise.all(tasks);
	console.info(
		"CMS core D1 queries for 10 buffered pages before reservation cleanup",
		counts,
	);
	expect(counts.revisions).toBe(0);
	// One guard for each DELETE; the ten SELECTs and response borrows add no queries.
	expect(counts.writeChecks).toBe(10);
	expect(counts.queries).toBe(12);
}, 20_000);

test("native body publication preserves a sibling cache entry and shared changes invalidate it", async () => {
	const identity = await site();
	const namespace = (
		env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
	).DB_DO;
	const stub = namespace.get(
		namespace.idFromName(identity.slug),
	) as unknown as EmDashDBStub;
	await stub.query(
		"CREATE TABLE ec_pages (id TEXT PRIMARY KEY, status TEXT, content TEXT, title TEXT, version INTEGER, updated_at TEXT)",
	);
	await stub.query(
		"INSERT INTO ec_pages VALUES ('entry-a', 'published', 'before', 'A', 1, 'before'), ('entry-b', 'published', 'before', 'B', 1, 'before')",
	);
	const config = async (): Promise<PageCacheRevisions> =>
		JSON.parse(
			(
				await platformD1
					.prepare("SELECT config FROM cms_sites WHERE id = ?")
					.bind(identity.siteId)
					.first<{ config: string | null }>()
			)?.config ?? "{}",
		);
	const bodies = new Map<string, string>();
	const serve = async (id: string, declared = true) => {
		const tasks: Promise<unknown>[] = [];
		const response = await cachedTenantPage({
			cache: (caches as unknown as { default: Cache }).default,
			key: new Request(
				`https://cache.example/${identity.slug}/${id}/${declared}`,
			),
			templateSlug: "tedix",
			pathname: "/page",
			revisions: await config(),
			waitUntil: (task) => tasks.push(task),
			render: async () => {
				const result = await stub.queryWithRestorePermit(
					identity,
					"SELECT * FROM ec_pages WHERE id = ?",
					[id],
				);
				const response = new Response(String(result.rows[0]?.content), {
					headers: { "Content-Type": "text/html", [NATIVE_PAGE_HEADER]: id },
				});
				if (!declared) response.headers.delete(NATIVE_PAGE_HEADER);
				return response;
			},
		});
		bodies.set(id, await response.text());
		await Promise.all(tasks);
		expect(response.headers.has(NATIVE_PAGE_HEADER)).toBe(false);
		expect(response.headers.has(PAGE_REVISION_HEADER)).toBe(false);
		return response.headers.get("X-Tedix-Page-Cache");
	};
	expect(nativePageBucket("entry-a")).not.toBe(nativePageBucket("entry-b"));
	await (caches as unknown as { default: Cache }).default.put(
		new Request(`https://cache.example/${identity.slug}/entry-a/true`),
		pageCacheEntry(
			new Response("legacy", { headers: { "Content-Type": "text/html" } }),
			{ freshSeconds: 1800, staleSeconds: 0 },
			Date.now(),
		),
	);
	expect(await serve("entry-a")).toBe("MISS");
	expect(await serve("entry-b")).toBe("MISS");
	expect(await serve("entry-b", false)).toBe("MISS");
	const shared = (await config()).pageCacheSharedRevision;
	await stub.query(
		"CREATE TABLE revisions (id TEXT PRIMARY KEY, collection TEXT, entry_id TEXT, data TEXT)",
	);
	await stub.queryWithRestorePermit(
		identity,
		'insert into "revisions" ("id", "collection", "entry_id", "data") values (?, ?, ?, ?)',
		["rev-a", "pages", "entry-a", "{}"],
	);
	expect((await config()).pageCacheSharedRevision).toBe(shared);
	expect(await serve("entry-b")).toBe("HIT");
	expect(await serve("entry-a")).toBe("MISS");
	await stub.queryWithRestorePermit(
		identity,
		'UPDATE "ec_pages" SET "content" = ?, "version" = version + 1 WHERE "id" = ?',
		["after", "entry-a"],
	);
	expect((await config()).pageCacheSharedRevision).toBe(shared);
	expect(await serve("entry-b")).toBe("HIT");
	expect(await serve("entry-a")).toBe("MISS");
	expect(await serve("entry-b", false)).toBe("MISS");
	expect(bodies.get("entry-a")).toBe("after");
	await stub.queryWithRestorePermit(
		identity,
		'UPDATE "ec_pages" SET "title" = ? WHERE "id" = ?',
		["New title", "entry-a"],
	);
	expect((await config()).pageCacheSharedRevision).not.toBe(shared);
	expect(await serve("entry-b")).toBe("MISS");
	await stub.query(
		"CREATE TRIGGER update_sibling AFTER UPDATE ON ec_pages BEGIN UPDATE ec_pages SET content = 'triggered' WHERE id = 'entry-b'; END",
	);
	await stub.queryWithRestorePermit(
		identity,
		"UPDATE ec_pages SET content = ? WHERE id = ?",
		["trigger", "entry-a"],
	);
	expect(await serve("entry-b")).toBe("MISS");
	expect(bodies.get("entry-b")).toBe("triggered");
	await reservationExpiry();
}, 20_000);

test("page-cache revision changes on tenant writes but not reads", async () => {
	const identity = await site();
	const namespace = (
		env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
	).DB_DO;
	const stub = namespace.get(namespace.idFromName(identity.slug));
	const revision = async () =>
		(
			await platformD1
				.prepare(
					"SELECT json_extract(config, '$.pageCacheRevision') AS revision FROM cms_sites WHERE id = ?",
				)
				.bind(identity.siteId)
				.first<{ revision: string | null }>()
		)?.revision;
	const before = await revision();
	await stub.queryWithRestorePermit(identity, "SELECT * FROM content");
	expect(await revision()).toBe(before);
	await stub.queryWithRestorePermit(
		identity,
		'UPDATE "content" SET title = ? WHERE id = -1',
		["Nothing"],
	);
	expect(await revision()).toBe(before);
	await stub.query(
		"CREATE TABLE _emdash_404_log (id INTEGER PRIMARY KEY, hits INTEGER)",
	);
	await stub.queryWithRestorePermit(
		identity,
		'INSERT INTO "_emdash_404_log" (id, hits) VALUES (1, 1) ON CONFLICT (id) DO UPDATE SET hits = hits + 1',
	);
	expect(await revision()).toBe(before);
	await stub.batchQueryWithRestorePermit(identity, [
		{ sql: "UPDATE _emdash_404_log SET hits = hits + 1 WHERE id = 1" },
	]);
	expect(await revision()).toBe(before);
	await stub.query(
		"CREATE TABLE options (name TEXT PRIMARY KEY, value TEXT, revision TEXT)",
	);
	const optionUpsert =
		'insert into "options" ("name", "value", "revision") values (?, ?, ?) on conflict ("name") do update set "value" = ?, "revision" = ?';
	await stub.query(
		"CREATE TABLE _emdash_cron_tasks (id INTEGER PRIMARY KEY, status TEXT, locked_at TEXT, plugin_id TEXT DEFAULT 'example', task_name TEXT DEFAULT 'test', schedule TEXT DEFAULT '* * * * *', is_oneshot INTEGER DEFAULT 0, data TEXT, next_run_at TEXT DEFAULT 'before', enabled INTEGER DEFAULT 1)",
	);
	const recoverLocks =
		"UPDATE _emdash_cron_tasks SET status = 'idle', locked_at = NULL WHERE status = 'running' AND locked_at < ?";
	await stub.queryWithRestorePermit(identity, recoverLocks, ["now"]);
	expect(await revision()).toBe(before);
	await stub.query(
		"INSERT INTO _emdash_cron_tasks (id, status, locked_at) VALUES (1, 'running', 'before')",
	);
	await stub.batchQueryWithRestorePermit(identity, [
		{ sql: recoverLocks, params: ["now"] },
	]);
	const claimTasks =
		"UPDATE _emdash_cron_tasks SET status = 'running', locked_at = ? WHERE id IN (SELECT id FROM _emdash_cron_tasks WHERE next_run_at <= ? AND status = 'idle' AND enabled = 1 ORDER BY next_run_at ASC LIMIT 10) RETURNING id, plugin_id, task_name, schedule, is_oneshot, data, next_run_at";
	expect(
		await stub.queryWithRestorePermit(identity, claimTasks, ["now", "now"]),
	).toMatchObject({ rows: [{ id: 1 }] });
	expect(
		await stub.queryWithRestorePermit(identity, claimTasks, ["now", "now"]),
	).toMatchObject({ rows: [] });
	expect(await revision()).toBe(before);
	await stub.queryWithRestorePermit(identity, optionUpsert, [
		"system:scheduler:last_completed_at",
		'"now"',
		"r1",
		'"now"',
		"r1",
	]);
	expect(await revision()).toBe(before);
	await stub.query(
		"CREATE TABLE _emdash_media_usage_reconciliations (collection_id TEXT PRIMARY KEY, state TEXT, next_attempt_at TEXT, lease_expires_at TEXT, updated_at TEXT)",
	);
	await stub.query(
		"CREATE TABLE _emdash_media_usage_work (collection_id TEXT, content_id TEXT, state TEXT, lease_token TEXT, updated_at TEXT)",
	);
	await stub.query(
		"INSERT INTO _emdash_media_usage_work (collection_id, content_id, state) VALUES ('c', 'e', 'pending')",
	);
	await stub.queryWithRestorePermit(
		identity,
		"WITH pending_candidates AS (SELECT * FROM _emdash_media_usage_reconciliations WHERE state = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?), retry_candidates AS (SELECT * FROM _emdash_media_usage_reconciliations WHERE state = 'retry' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?), leased_candidates AS (SELECT * FROM _emdash_media_usage_reconciliations WHERE state = 'leased' AND lease_expires_at <= ? ORDER BY lease_expires_at LIMIT ?), candidates AS (SELECT * FROM pending_candidates UNION ALL SELECT * FROM retry_candidates UNION ALL SELECT * FROM leased_candidates) SELECT * FROM candidates LIMIT ?",
		["now", 10, "now", 10, "now", 10, 10],
	);
	expect(
		await stub.queryWithRestorePermit(
			identity,
			"WITH due AS (SELECT collection_id, content_id FROM _emdash_media_usage_work WHERE state = 'pending' LIMIT ?) UPDATE _emdash_media_usage_work SET state = 'leased', lease_token = ?, updated_at = ? WHERE EXISTS (SELECT 1 FROM due WHERE due.content_id = _emdash_media_usage_work.content_id)",
			[10, "lease", "now"],
		),
	).toMatchObject({ changes: 1 });
	expect(await revision()).toBe(before);
	await stub.query(
		"CREATE TABLE _plugin_storage (plugin_id TEXT, collection TEXT, data TEXT)",
	);
	await stub.query(
		"CREATE TABLE _plugin_indexes (plugin_id TEXT, collection TEXT, index_name TEXT, fields TEXT, PRIMARY KEY (plugin_id, collection, index_name))",
	);
	const indexSql =
		"CREATE INDEX IF NOT EXISTS \"idx_plugin_example_items_created_at\" ON _plugin_storage(plugin_id, collection, json_extract(data, '$.created_at'))";
	const indexRow = {
		sql: 'insert into "_plugin_indexes" ("plugin_id", "collection", "index_name", "fields") values (?, ?, ?, ?) on conflict ("plugin_id", "collection", "index_name") do update set "fields" = ?',
		params: [
			"example",
			"items",
			"idx_plugin_example_items_created_at",
			'["created_at"]',
			'["created_at"]',
		],
	};
	await stub.queryWithRestorePermit(identity, indexSql);
	await stub.queryWithRestorePermit(identity, indexRow.sql, indexRow.params);
	await stub.batchQueryWithRestorePermit(identity, [
		{ sql: indexSql },
		indexRow,
	]);
	await stub.queryWithRestorePermit(
		identity,
		'DROP INDEX IF EXISTS "idx_plugin_example_items_created_at"',
	);
	await stub.queryWithRestorePermit(
		identity,
		'DELETE FROM "_plugin_indexes" WHERE plugin_id = ? AND collection = ? AND index_name = ?',
		["example", "items", "idx_plugin_example_items_created_at"],
	);
	expect(await revision()).toBe(before);
	await stub.queryWithRestorePermit(identity, optionUpsert, [
		"site:title",
		'"New title"',
		"r2",
		'"New title"',
		"r2",
	]);
	const afterSettings = await revision();
	expect(afterSettings).not.toBe(before);
	// Nothing read the site since that rotation, so no cached page can be
	// older than these writes: one rotation covers the whole burst.
	await stub.queryWithRestorePermit(
		identity,
		"INSERT INTO content (title) VALUES (?)",
		["Published"],
	);
	await stub.batchQueryWithRestorePermit(identity, [
		{ sql: "UPDATE content SET title = ?", params: ["Burst"] },
		{ sql: "INSERT INTO content (title) VALUES (?)", params: ["Burst"] },
	]);
	expect(await revision()).toBe(afterSettings);
	await stub.queryWithRestorePermit(identity, "SELECT * FROM content");
	await stub.queryWithRestorePermit(
		identity,
		"INSERT INTO content (title) VALUES (?)",
		["Published"],
	);
	const published = await revision();
	expect(published).not.toBe(afterSettings);
	await stub.query("CREATE VIEW editable_content AS SELECT * FROM content");
	await stub.query(
		"CREATE TRIGGER edit_content INSTEAD OF UPDATE ON editable_content BEGIN UPDATE content SET title = NEW.title WHERE id = OLD.id; END",
	);
	await stub.queryWithRestorePermit(identity, "SELECT * FROM content");
	expect(
		await stub.queryWithRestorePermit(
			identity,
			"UPDATE editable_content SET title = 'Via trigger'",
		),
	).toMatchObject({ changes: 0 });
	const triggered = await revision();
	expect(triggered).not.toBe(published);
	await stub.queryWithRestorePermit(identity, "SELECT * FROM content");
	await stub.queryWithRestorePermit(
		identity,
		"WITH errors AS (SELECT * FROM _emdash_404_log) UPDATE content SET title = ? WHERE EXISTS (SELECT 1 FROM errors)",
		["Published with error context"],
	);
	const contextualWrite = await revision();
	expect(contextualWrite).not.toBe(triggered);
	await stub.batchQueryWithRestorePermit(identity, [
		{ sql: "SELECT * FROM content" },
		{ sql: "UPDATE _emdash_404_log SET hits = hits + 1 WHERE id = 1" },
		{ sql: "UPDATE content SET title = ?", params: ["Republished"] },
	]);
	expect(await revision()).not.toBe(contextualWrite);
	const beforePluginWrite = await revision();
	await stub.queryWithRestorePermit(identity, "SELECT * FROM content");
	await stub.batchQueryWithRestorePermit(identity, [
		{ sql: indexSql },
		indexRow,
		{
			sql: "INSERT INTO _plugin_storage (plugin_id, collection, data) VALUES (?, ?, ?)",
			params: ["example", "items", '{"created_at":"now"}'],
		},
	]);
	expect(await revision()).not.toBe(beforePluginWrite);
});
