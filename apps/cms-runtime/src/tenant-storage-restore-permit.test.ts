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
} from "@tedix/db/queries/cms-restore-fences/fences";

import { EmDashDB, type EmDashDBStub } from "./emdash-db";
import { publishedFallback } from "./published-fallback";
import { TenantEmDashDB, TenantR2, TenantSession } from "./tenant-storage";
import { withCmsRestoreResponsePermit } from "./tenant-restore-fence";
import {
	CmsRestoreFenceUnavailableError,
	leasedCmsRestorePermitQueries,
} from "./tenant-restore-permit-queries";
import { PublicRestorePermits } from "./public-restore-permits";
import { sweepCmsRestorePermitLeases } from "./cms-restore-permit-leases";
import { cachedTenantPage, pageCacheEntry } from "./tenant-page-cache";
import {
	NATIVE_PAGE_HEADER,
	PAGE_REVISION_HEADER,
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
	const coordinator = coordinatorFor(identity.slug);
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

function tenantDb(identity: Awaited<ReturnType<typeof site>>): TenantEmDashDB {
	return Object.assign(Object.create(TenantEmDashDB.prototype), {
		ctx: { props: { name: identity.slug, ...identity } },
		env: { DB_DO: coordinators() },
	}) as TenantEmDashDB;
}

function coordinators(): DurableObjectNamespace<EmDashDB> {
	return (env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }).DB_DO;
}

function coordinatorFor(slug: string) {
	const namespace = coordinators();
	return namespace.get(namespace.idFromName(slug));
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
				withDb: (run) => run(db),
				waitUntil: (task) => tasks.push(task),
				abort,
			}),
			(run) => run(db),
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
			const coordinator = coordinatorFor(identity.slug);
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
		const coordinator = coordinatorFor(identity.slug);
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
		const entrypoint = tenantDb(identity);
		await entrypoint.query("SELECT 1");
		await entrypoint.batchQuery([{ sql: "SELECT 2" }]);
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
		expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
	}, 20_000);

	test("concurrent SQL writes and a mixed batch share admission without sharing results", async () => {
		const identity = await site();
		const database = tenantDb(identity);
		await Promise.all([
			database.query("INSERT INTO content VALUES (1, 'first')"),
			tenantDb(identity).query("INSERT INTO content VALUES (2, 'second')"),
		]);
		await database.batchQuery([
			{ sql: "SELECT 1" },
			{ sql: "INSERT INTO content VALUES (3, 'batch')" },
		]);
		expect(await countPermits(identity.siteId)).toBe(1);
		await expect(
			database.query("SELECT title FROM content ORDER BY id"),
		).resolves.toMatchObject({
			rows: [{ title: "first" }, { title: "second" }, { title: "batch" }],
		});
	});

	test("coordinator rejects a mismatched site before admission", async () => {
		const identity = await site();
		const coordinator = coordinatorFor(identity.slug);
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

	test("a warm reservation cannot dispatch SQL, collection, R2, or session mutations after close", async () => {
		const identity = await site();
		const database = tenantDb(identity);
		await database.query("INSERT INTO content VALUES (1, 'original')");
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const put = vi.fn();
		const remove = vi.fn();
		const media = tenantR2(identity);
		const session = tenantSession(identity, { put, delete: remove });
		const fence = { ...identity, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		await expect(
			database.query("UPDATE content SET title = 'stale'"),
		).rejects.toThrow("fence unavailable");
		await expect(
			database.batchQuery([
				{ sql: "SELECT 1" },
				{ sql: "DELETE FROM content" },
			]),
		).rejects.toThrow("fence unavailable");
		// Call the real SQL-side guard directly so a failure in its own fence
		// check cannot be hidden by the entrypoint's outer storage permit.
		const coordinator = coordinatorFor(identity.slug);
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
		await expect(guard()).rejects.toThrow("fence unavailable");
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
		expect(fetch).not.toHaveBeenCalled();
		expect(put).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
		await expect(
			database.query("SELECT title FROM content"),
		).resolves.toMatchObject({
			rows: [{ title: "original" }],
		});
	});

	test("releases a failed SQL reservation after expiry and leaves another site usable", async () => {
		const closedSite = await site();
		const openSite = await site();
		const fence = { ...closedSite, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		await expect(
			tenantDb(closedSite).batchQuery([{ sql: "SELECT 1" }]),
		).rejects.toThrow("fence unavailable");
		await expect(
			tenantDb(openSite).query("INSERT INTO missing_table VALUES (1)"),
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
		await vi.waitFor(() => expect(finishPut).toBeDefined());
		finishPut();
		await vi.waitFor(() => expect(finishHead).toBeDefined());
		await reservationExpiry();
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
		finishHead();
		await pending;
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(0);
	}, 20_000);

	test("a restore cannot release the shared permit until the last storage borrower exits", async () => {
		const identity = await site();
		const finishPut = Promise.withResolvers<void>();
		const finishDelete = Promise.withResolvers<void>();
		const put = vi.fn(() => finishPut.promise);
		const remove = vi.fn(() => finishDelete.promise);
		const session = tenantSession(identity, { put, delete: remove });
		const pendingPut = session.put("one", "value");
		await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
		const pendingDelete = session.delete("two");
		const fence = { ...identity, generation: "g1", captureId: "c1" };
		try {
			await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
			expect(await countPermits(identity.siteId)).toBe(1);
			expect(await closeCmsRestoreFence(db, fence)).toBe(true);
			await reservationExpiry();
			expect(await releaseCmsRestoreFence(db, fence)).toBe(false);
			finishPut.resolve();
			await pendingPut;
			expect(await releaseCmsRestoreFence(db, fence)).toBe(false);
		} finally {
			finishPut.resolve();
			finishDelete.resolve();
			await Promise.all([pendingPut, pendingDelete]);
		}
		expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
		await expect(session.put("stale", "value")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		await expect(
			tenantDb({ ...identity, restoreEpoch: 1 }).query("SELECT 1"),
		).resolves.toMatchObject({ rows: [{ "1": 1 }] });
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

test("native body publication preserves a sibling cache entry and shared changes invalidate it", async () => {
	const identity = await site();
	const stub = coordinatorFor(identity.slug) as unknown as EmDashDBStub;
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
	await stub.query(
		"CREATE TABLE revisions (id TEXT PRIMARY KEY, collection TEXT, entry_id TEXT, data TEXT)",
	);
	await stub.queryWithRestorePermit(
		identity,
		'insert into "revisions" ("id", "collection", "entry_id", "data") values (?, ?, ?, ?)',
		["rev-a", "pages", "entry-a", "{}"],
	);
	expect(await serve("entry-b")).toBe("HIT");
	expect(await serve("entry-a")).toBe("MISS");
	await stub.queryWithRestorePermit(
		identity,
		'UPDATE "ec_pages" SET "content" = ?, "version" = version + 1 WHERE "id" = ?',
		["after", "entry-a"],
	);
	expect(await serve("entry-b")).toBe("HIT");
	expect(await serve("entry-a")).toBe("MISS");
	expect(await serve("entry-b", false)).toBe("MISS");
	expect(bodies.get("entry-a")).toBe("after");
	await stub.queryWithRestorePermit(
		identity,
		'UPDATE "ec_pages" SET "title" = ? WHERE "id" = ?',
		["New title", "entry-a"],
	);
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

test("page-cache revisions distinguish content writes from reads and maintenance", async () => {
	const identity = await site();
	const stub = coordinatorFor(identity.slug);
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
	await stub.query("INSERT INTO _emdash_404_log VALUES (1, 1)");
	await stub.query(
		"CREATE TABLE options (name TEXT PRIMARY KEY, value TEXT, revision TEXT)",
	);
	const optionUpsert =
		'insert into "options" ("name", "value", "revision") values (?, ?, ?) on conflict ("name") do update set "value" = ?, "revision" = ?';
	await stub.query(
		"CREATE TABLE _emdash_cron_tasks (id INTEGER PRIMARY KEY, status TEXT, locked_at TEXT)",
	);
	await stub.query(
		"INSERT INTO _emdash_cron_tasks (id, status, locked_at) VALUES (1, 'running', 'before')",
	);
	await stub.batchQueryWithRestorePermit(identity, [
		{ sql: "UPDATE _emdash_404_log SET hits = hits + 1 WHERE id = 1" },
		{
			sql: "UPDATE _emdash_cron_tasks SET status = 'idle', locked_at = NULL WHERE id = 1",
		},
	]);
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
		"CREATE TABLE _emdash_media_usage_work (id INTEGER PRIMARY KEY, state TEXT)",
	);
	await stub.query(
		"INSERT INTO _emdash_media_usage_work VALUES (1, 'pending')",
	);
	await stub.queryWithRestorePermit(
		identity,
		"WITH due AS (SELECT id FROM _emdash_media_usage_work WHERE state = 'pending') UPDATE _emdash_media_usage_work SET state = 'leased' WHERE id IN (SELECT id FROM due)",
	);
	expect(await revision()).toBe(before);
	await stub.query(
		"CREATE TABLE _plugin_storage (plugin_id TEXT, collection TEXT, data TEXT)",
	);
	const indexSql =
		"CREATE INDEX IF NOT EXISTS idx_plugin_example ON _plugin_storage(plugin_id)";
	await stub.queryWithRestorePermit(identity, indexSql);
	expect(await revision()).toBe(before);
	await stub.queryWithRestorePermit(
		identity,
		"DROP INDEX IF EXISTS idx_plugin_example",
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
		{ sql: indexSql },
		{ sql: "INSERT INTO _plugin_storage VALUES ('example', 'items', '{}')" },
	]);
	expect(await revision()).not.toBe(contextualWrite);
});
