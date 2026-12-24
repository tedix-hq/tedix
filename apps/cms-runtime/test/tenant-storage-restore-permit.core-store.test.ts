/**
 * The shared-core half of src/tenant-storage-restore-permit.test.ts, run
 * against migrated Postgres. Tenant storage, session and SQL borrowers reach
 * the DB_DO coordinator's permit code through an in-process namespace; the
 * Workerd suite keeps the tenant SQLite and published-page behaviour.
 */
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type { DbClient } from "@tedix/db/client";
import type { DbQueryClient } from "@tedix/db/query-client";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import {
	closeCmsRestoreFence,
	getCmsRestoreEpoch,
	getCmsRestoreFenceState,
	reconcileCmsRestoreOuterPermits,
	releaseCmsRestoreFence,
} from "@tedix/db/queries/cms-restore-fences/fences";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import {
	cmsSites,
	organizations,
} from "../../../packages/db/src/schema-pg/core";
import {
	batchQueryWithRestorePermit,
	executeCollectionDeletionGuardWithRestorePermit,
	queryWithRestorePermit,
	runWithRestorePermit,
	type PermitContext,
} from "../src/emdash-permits";
import { closeCmsSiteRestoreFence } from "../src/emdash-site-restore-fence";
import { PublicRestorePermits } from "../src/public-restore-permits";
import { TenantR2, TenantSession } from "../src/tenant-r2-session";
import { CmsRestoreFenceUnavailableError } from "../src/tenant-restore-permit-queries";

const factory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@tedix/db/core-store/client", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: (env: CoreStoreEnv) => factory.create(env),
}));
vi.mock("cloudflare:workers", () => ({
	WorkflowEntrypoint: class {},
	WorkerEntrypoint: class {
		constructor(
			public ctx: unknown,
			public env: unknown,
		) {}
	},
	DurableObject: class {},
}));

let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;
let db: DbClient;
const queryDb = () => db as unknown as DbQueryClient;
const organizationId = crypto.randomUUID();

/** Routes DB_DO RPCs to the in-process coordinator named by the slug. */
const coordinators = new Map<string, PermitContext>();
const namespace = {
	idFromName: (name: string) => ({ toString: () => name }),
	get: (id: { toString(): string }) => {
		const name = id.toString();
		if (name.startsWith("published-fallback:"))
			return { publishedFallback: async () => ({ generation: null }) };
		const object = coordinators.get(name);
		if (!object) throw new Error(`no coordinator for ${name}`);
		return {
			runWithRestorePermit: (
				identity: Parameters<typeof runWithRestorePermit>[1],
				run: () => Promise<void>,
			) => runWithRestorePermit(object, identity, run),
		};
	},
};
const env = {
	CORE_STORE: "postgres",
	// Any accidental D1 access must fail on the Postgres path.
	PLATFORM_DB: {
		prepare() {
			throw new Error("Postgres request touched D1");
		},
	} as unknown as D1Database,
	DB_DO: namespace,
};

beforeAll(async () => {
	fixture = await createMigratedPostgres();
	db = fixture.db;
	factory.create.mockImplementation(() => ({ db, close: async () => {} }));
	await db
		.insert(organizations)
		.values({ id: organizationId, slug: "storage-permits", name: "Permits" });
}, 30_000);
afterAll(async () => {
	await fixture?.close();
});

let now = 0;
const expiries: Array<{ at: number; task: () => Promise<void> }> = [];
async function reservationExpiry() {
	now += 10_100;
	for (const { at, task } of expiries.splice(0)) {
		expect(now).toBeGreaterThanOrEqual(at);
		await task();
	}
}
afterEach(async () => {
	await reservationExpiry();
	vi.unstubAllGlobals();
});

type Identity = { siteId: string; slug: string; restoreEpoch: number };

/** A site with its DB_DO coordinator's permit state, without tenant SQLite. */
async function site(): Promise<Identity & { object: PermitContext }> {
	const siteId = crypto.randomUUID();
	const identity = { siteId, slug: `tenant-${siteId}`, restoreEpoch: 0 };
	await db.insert(cmsSites).values({
		id: siteId,
		organizationId,
		slug: identity.slug,
		name: "Tenant",
		canonicalUrl: `https://${identity.slug}.example.test`,
	});
	const object = {
		ctx: {
			id: { toString: () => identity.slug },
			storage: {},
			waitUntil: () => {},
			abort: vi.fn(),
		},
		env,
		databasePermits: new PublicRestorePermits(undefined, {
			now: () => now,
			schedule: (task, delayMs) => {
				expiries.push({ at: now + delayMs, task });
				return Promise.resolve();
			},
		}),
		state: { databaseAdmission: Promise.resolve(), activeWrites: new Set() },
	} as unknown as PermitContext;
	coordinators.set(identity.slug, object);
	return { ...identity, object };
}

function identityOf({ siteId, slug, restoreEpoch }: Identity): Identity {
	return { siteId, slug, restoreEpoch };
}

function fence(identity: Identity) {
	return {
		...identityOf(identity),
		generation: crypto.randomUUID(),
		captureId: crypto.randomUUID(),
	};
}

async function permitRows(siteId: string) {
	const { rows } = await fixture.engine.query<{ id: string; kind: string }>(
		"SELECT id, kind FROM cms_restore_permits WHERE site_id = $1 ORDER BY id",
		[siteId],
	);
	return rows;
}

const inFlight = async (identity: Identity) =>
	(await getCmsRestoreFenceState(queryDb(), identityOf(identity))).inFlight;

function sql(
	identity: Identity,
	statement: string,
	run: () => Promise<{ rows: unknown[] }> = async () => ({ rows: [] }),
	object = (identity as { object?: PermitContext }).object!,
) {
	return queryWithRestorePermit(
		object,
		identityOf(identity),
		statement,
		[],
		undefined,
		run as never,
	);
}

function tenantSession(identity: Identity, storage: Record<string, unknown>) {
	return Object.assign(Object.create(TenantSession.prototype), {
		ctx: { props: identityOf(identity) },
		env: { DB_DO: namespace, SESSION: storage },
	}) as TenantSession;
}

function tenantR2(identity: Identity) {
	return Object.assign(Object.create(TenantR2.prototype), {
		ctx: {
			props: {
				...identityOf(identity),
				accountId: "account",
				bucketName: "media",
				token: "test-token",
			},
		},
		env: { DB_DO: namespace },
	}) as TenantR2;
}

describe("nested tenant storage restore permits on migrated Postgres", () => {
	test("SQL reads share a nested claim that outer reconciliation cannot reclaim", async () => {
		const identity = await site();
		const read = async () => ({ rows: [{ value: 1 }] });
		await sql(identity, "SELECT 1", read);
		await batchQueryWithRestorePermit(
			identity.object,
			identityOf(identity),
			[{ sql: "SELECT 2" }],
			undefined,
			async () => [],
		);
		expect(await permitRows(identity.siteId)).toEqual([
			{ id: expect.stringMatching(/^lease:v1:/), kind: "nested" },
		]);
		const closed = fence(identity);
		expect(await closeCmsRestoreFence(queryDb(), closed)).toBe(true);
		expect(await reconcileCmsRestoreOuterPermits(queryDb(), closed)).toBe(0);
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(false);
		// The live row still admits readers without a ledger read; the close
		// waits for it to expire instead.
		await expect(sql(identity, "SELECT 1", read)).resolves.toEqual({
			rows: [{ value: 1 }],
		});
		await reservationExpiry();
		await expect(sql(identity, "SELECT 1", read)).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(true);
	});

	test("concurrent writes and a mixed batch share admission without sharing results", async () => {
		const identity = await site();
		const results = await Promise.all([
			sql(identity, "INSERT INTO content VALUES (1)", async () => ({
				rows: [{ id: 1 }],
			})),
			sql(identity, "INSERT INTO content VALUES (2)", async () => ({
				rows: [{ id: 2 }],
			})),
			batchQueryWithRestorePermit(
				identity.object,
				identityOf(identity),
				[{ sql: "SELECT 1" }, { sql: "INSERT INTO content VALUES (3)" }],
				undefined,
				async () => [{ rows: [] }, { rows: [{ id: 3 }] }],
			),
		]);
		expect(results).toEqual([
			{ rows: [{ id: 1 }] },
			{ rows: [{ id: 2 }] },
			[{ rows: [] }, { rows: [{ id: 3 }] }],
		]);
		expect(await permitRows(identity.siteId)).toHaveLength(1);
	});

	test("coordinator rejects a mismatched site before admission", async () => {
		const identity = await site();
		const run = vi.fn(async () => ({ rows: [] }));
		await expect(
			sql(
				{ ...identity, slug: "another-site" },
				"INSERT INTO content (id) VALUES (1)",
				run,
				identity.object,
			),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		expect(run).not.toHaveBeenCalled();
		expect(await inFlight(identity)).toBe(0);
	});

	test("a warm reservation cannot dispatch batch, collection, R2, or session mutations after close", async () => {
		const identity = await site();
		await sql(identity, "INSERT INTO content VALUES (1)");
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const put = vi.fn();
		const remove = vi.fn();
		const run = vi.fn();
		const media = tenantR2(identity);
		const session = tenantSession(identity, { put, delete: remove });
		expect(await closeCmsRestoreFence(queryDb(), fence(identity))).toBe(true);
		await expect(
			batchQueryWithRestorePermit(
				identity.object,
				identityOf(identity),
				[{ sql: "SELECT 1" }, { sql: "DELETE FROM content" }],
				undefined,
				run,
			),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		await expect(
			executeCollectionDeletionGuardWithRestorePermit(
				identity.object,
				identityOf(identity),
				{
					action: "fence",
					collectionId: "content",
					collectionSlug: "content",
					leaseToken: "lease",
					forceDelete: false,
				} as never,
				run,
			),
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
		expect(run).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
		expect(put).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});

	test("releases a failed SQL reservation after expiry and leaves another site usable", async () => {
		const closedSite = await site();
		const openSite = await site();
		const closed = fence(closedSite);
		expect(await closeCmsRestoreFence(queryDb(), closed)).toBe(true);
		await expect(
			batchQueryWithRestorePermit(
				closedSite.object,
				identityOf(closedSite),
				[{ sql: "SELECT 1" }],
				undefined,
				async () => [],
			),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		await expect(
			sql(openSite, "INSERT INTO missing_table VALUES (1)", async () => {
				throw new Error("no such table: missing_table");
			}),
		).rejects.toThrow("no such table");
		expect(await inFlight(openSite)).toBe(1);
		const put = vi.fn();
		await tenantSession(openSite, { put }).put("key", "value");
		expect(put).toHaveBeenCalledWith(
			`${openSite.slug}:key`,
			"value",
			undefined,
		);
		await reservationExpiry();
		expect(await inFlight(openSite)).toBe(0);
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(true);
	});

	test("epoch close waits for actual delayed writes, ignores orphan rows, and refuses later writes", async () => {
		const identity = await site();
		await fixture.engine.query(
			"INSERT INTO cms_restore_permits (id, site_id, slug, kind) VALUES ($1, $2, $3, 'scheduled')",
			[crypto.randomUUID(), identity.siteId, identity.slug],
		);
		const entered = Promise.withResolvers<void>();
		const delayed = Promise.withResolvers<void>();
		const write = vi.fn();
		const active = runWithRestorePermit(
			identity.object,
			identityOf(identity),
			async () => {
				entered.resolve();
				await delayed.promise;
				write();
			},
		);
		await entered.promise;
		let closed = false;
		const closing = closeCmsSiteRestoreFence(identity.object, {
			...fence(identity),
			generation: "coordinated",
		}).then((result) => {
			closed = true;
			return result;
		});
		const lateWrite = vi.fn();
		try {
			await vi.waitFor(() =>
				expect(identity.object.state.closingRestore).toBeDefined(),
			);
			await expect(
				tenantSession(identity, { put: lateWrite }).put("late", "value"),
			).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
			expect(lateWrite).not.toHaveBeenCalled();
			expect(closed).toBe(false);
			expect(await getCmsRestoreEpoch(queryDb(), identity)).toBe(0);
			delayed.resolve();
			await active;
			expect(write).toHaveBeenCalledOnce();
			expect(await closing).toBe(true);
			expect(await getCmsRestoreEpoch(queryDb(), identity)).toBe(1);
			// The orphan and idle shared row remain: neither participates in close.
			expect(await permitRows(identity.siteId)).toHaveLength(2);
			await expect(
				tenantSession(identity, { put: lateWrite }).put("stale", "value"),
			).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
			expect(lateWrite).not.toHaveBeenCalled();
		} finally {
			delayed.resolve();
			await active;
			await closing;
		}
	});

	test("holds a streamed R2 PUT through its post-write metadata read", async () => {
		const identity = await site();
		const finishPut = Promise.withResolvers<void>();
		const finishHead = Promise.withResolvers<void>();
		const reached = { put: false, head: false };
		const fetch = vi.fn(async (_url: string, init: RequestInit) => {
			if (init.method === "PUT") {
				await new Response(init.body).arrayBuffer();
				reached.put = true;
				await finishPut.promise;
				return new Response(null, { status: 200 });
			}
			reached.head = true;
			await finishHead.promise;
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
		await vi.waitFor(() => expect(reached.put).toBe(true));
		finishPut.resolve();
		await vi.waitFor(() => expect(reached.head).toBe(true));
		await reservationExpiry();
		expect(await inFlight(identity)).toBe(1);
		finishHead.resolve();
		await expect(pending).resolves.toEqual({ httpEtag: '"hash"', size: 3 });
		expect(await inFlight(identity)).toBe(0);
	});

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
		const closed = fence(identity);
		try {
			await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
			expect(await permitRows(identity.siteId)).toHaveLength(1);
			expect(await closeCmsRestoreFence(queryDb(), closed)).toBe(true);
			await reservationExpiry();
			expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(false);
			finishPut.resolve();
			await pendingPut;
			expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(false);
		} finally {
			finishPut.resolve();
			finishDelete.resolve();
			await Promise.all([pendingPut, pendingDelete]);
		}
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(true);
		await expect(session.put("stale", "value")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		await expect(
			sql({ ...identity, restoreEpoch: 1 }, "SELECT 1", async () => ({
				rows: [{ value: 1 }],
			})),
		).resolves.toEqual({ rows: [{ value: 1 }] });
	});

	test.each(["pause", "deprovision"] as const)(
		"%s immediately refuses new writes and retains a live shared row",
		async (operation) => {
			const identity = await site();
			const finish = Promise.withResolvers<void>();
			const put = vi.fn(() => finish.promise);
			const session = tenantSession(identity, { put });
			const pending = session.put("one", "value");
			await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
			if (operation === "pause")
				await fixture.engine.query(
					"UPDATE cms_sites SET status = 'paused' WHERE id = $1",
					[identity.siteId],
				);
			else
				await fixture.engine.query(
					"INSERT INTO cms_deprovision_operations (id, organization_id, slug, status) VALUES ($1, $2, $3, 'running')",
					[identity.siteId, organizationId, identity.slug],
				);
			await expect(session.put("late", "value")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			await reservationExpiry();
			await expect(session.put("expired", "value")).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
			expect(put).toHaveBeenCalledOnce();
			expect(await permitRows(identity.siteId)).toHaveLength(1);
			finish.resolve();
			await pending;
			expect(await permitRows(identity.siteId)).toEqual([]);
		},
	);
});
