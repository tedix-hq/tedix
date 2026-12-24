/**
 * Plugin KV writes borrow the DB_DO shared reservation and re-check admission
 * in the object that executes SQL. The bridge and permit code run here against
 * migrated Postgres; the tenant SQLite is a stub that records what would run.
 */
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type { DbClient } from "@tedix/db/client";
import type { DbQueryClient } from "@tedix/db/query-client";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { closeCmsRestoreFence } from "@tedix/db/queries/cms-restore-fences/fences";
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
	queryWithRestorePermit,
	runWithRestorePermit,
	type PermitContext,
} from "../src/emdash-permits";
import { PublicRestorePermits } from "../src/public-restore-permits";
import { TenantPluginKvBridge } from "../src/tenant-plugin-kv-bridge";
import { CmsRestoreFenceUnavailableError } from "../src/tenant-restore-permit-queries";

const factory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@tedix/db/core-store/client", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: (env: CoreStoreEnv) => factory.create(env),
}));
vi.mock("cloudflare:workers", () => ({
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
const env = {
	CORE_STORE: "postgres",
	PLATFORM_DB: {
		prepare() {
			throw new Error("Postgres request touched D1");
		},
	} as unknown as D1Database,
};

beforeAll(async () => {
	fixture = await createMigratedPostgres();
	db = fixture.db;
	factory.create.mockImplementation(() => ({ db, close: async () => {} }));
	await db
		.insert(organizations)
		.values({ id: "org", slug: "plugin-kv", name: "Plugin KV" });
}, 30_000);
afterAll(async () => {
	await fixture?.close();
});

const expiries: Array<() => Promise<void>> = [];
let now = 0;
afterEach(async () => {
	now += 10_100;
	for (const task of expiries.splice(0)) await task();
});

async function permitRows(siteId: string) {
	const { rows } = await fixture.engine.query<{ id: string }>(
		"SELECT id FROM cms_restore_permits WHERE site_id = $1",
		[siteId],
	);
	return rows;
}

/** A bridge whose DB_DO stub runs the coordinator's permit code without tenant SQLite. */
async function bridgeFixture() {
	const siteId = crypto.randomUUID();
	const identity = { siteId, slug: `plugin-${siteId}`, restoreEpoch: 0 };
	await db.insert(cmsSites).values({
		id: siteId,
		organizationId: "org",
		slug: identity.slug,
		name: "Plugin",
		status: "active",
		canonicalUrl: `https://${identity.slug}.example.test`,
	});
	const object = {
		ctx: {
			id: { toString: () => identity.slug },
			storage: {},
			waitUntil: () => {},
			abort: vi.fn(),
		},
		env: {
			...env,
			DB_DO: { idFromName: (name: string) => ({ toString: () => name }) },
		},
		databasePermits: new PublicRestorePermits(undefined, {
			now: () => now,
			schedule: (task) => {
				expiries.push(task);
				return Promise.resolve();
			},
		}),
		state: { databaseAdmission: Promise.resolve(), activeWrites: new Set() },
	} as unknown as PermitContext;
	// `dispatch` models the RPC hop to the object; `sql` is the tenant SQLite write.
	const dispatch = vi.fn(async () => {});
	const sql = vi.fn(async () => ({ rows: [] }));
	const props = {
		tenantSlug: identity.slug,
		siteId,
		restoreEpoch: 0,
		pluginId: "sample",
		pluginVersion: "1.0.0",
		grants: ["kv:write"],
		invocationId: crypto.randomUUID(),
	};
	const bridge = Object.assign(Object.create(TenantPluginKvBridge.prototype), {
		ctx: { props },
		env: {
			...env,
			DB_DO: {
				idFromName: (name: string) => name,
				get: () => ({
					runWithRestorePermit: (
						target: typeof identity,
						run: () => Promise<void>,
					) => runWithRestorePermit(object, target, run),
					queryWithRestorePermit: async (
						target: typeof identity,
						statement: string,
						params?: unknown[],
					) => {
						await dispatch();
						return queryWithRestorePermit(
							object,
							target,
							statement,
							params,
							undefined,
							sql,
						);
					},
				}),
			},
		},
	}) as TenantPluginKvBridge;
	bridge.kvBegin(props.invocationId);
	return {
		identity,
		bridge,
		dispatch,
		sql,
		operations: [
			() => bridge.kvSet("key", "value"),
			() => bridge.kvCompareAndSet("key", null, "value"),
			() => bridge.kvCompareAndDelete("key", "revision"),
			() => bridge.kvDelete("key"),
		],
		end: () => bridge.kvEnd(props.invocationId),
	};
}

describe("plugin KV shared restore permits on migrated Postgres", () => {
	test("a delayed SQL RPC refuses an invocation admitted before the restore close", async () => {
		const { identity, bridge, dispatch, sql, end } = await bridgeFixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		dispatch.mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
		});
		try {
			const pending = bridge.kvSet("key", "stale");
			const rejected = expect(pending).rejects.toThrow(
				"CMS restore fence unavailable",
			);
			await entered.promise;
			expect(
				await closeCmsRestoreFence(queryDb(), {
					...identity,
					generation: "g",
					captureId: "c",
				}),
			).toBe(true);
			release.resolve();
			await rejected;
			expect(sql).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			end();
		}
	});

	test("each write runs once while reusing the same reservation", async () => {
		const { identity, sql, operations, end } = await bridgeFixture();
		try {
			let reservation: string | undefined;
			for (const operation of operations) {
				sql.mockClear();
				await operation();
				expect(sql).toHaveBeenCalledOnce();
				const rows = await permitRows(identity.siteId);
				reservation ??= rows[0]?.id;
				expect(rows).toEqual([{ id: reservation }]);
			}
		} finally {
			end();
		}
	});

	test.each(["restore", "pause"] as const)(
		"%s refuses all KV writes before dispatch",
		async (reason) => {
			const { identity, dispatch, operations, end } = await bridgeFixture();
			try {
				if (reason === "restore")
					expect(
						await closeCmsRestoreFence(queryDb(), {
							...identity,
							generation: "generation",
							captureId: "capture",
						}),
					).toBe(true);
				else
					await fixture.engine.query(
						"UPDATE cms_sites SET status = 'paused' WHERE id = $1",
						[identity.siteId],
					);
				for (const operation of operations)
					await expect(operation()).rejects.toBeInstanceOf(
						CmsRestoreFenceUnavailableError,
					);
				expect(dispatch).not.toHaveBeenCalled();
			} finally {
				end();
			}
		},
	);
});
