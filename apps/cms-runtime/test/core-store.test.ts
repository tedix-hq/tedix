import { AsyncResource } from "node:async_hooks";
import type { WorkflowStep } from "cloudflare:workers";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { coreTable, type CoreStoreEnv } from "@tedix/db/core-store/client";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { createD1Facade } from "../../../packages/db/src/test/d1-facade";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { cmsSites } from "../../../packages/db/src/schema/cms-sites";
import { docsSites } from "../../../packages/db/src/schema/docs-sites";
import { organizations } from "../../../packages/db/src/schema/organizations";
import { tenantBundles } from "../../../packages/db/src/schema/tenant-bundles";
import {
	getCmsSiteBySlug,
	setCmsSiteStatus,
} from "@tedix/db/queries/cms-sites/records";
import {
	cmsDb,
	withCmsCoreStoreSteps,
	cmsQueryDb,
	freshCmsQueryDb,
	trackedCmsContext,
	withCmsCoreStore,
	type CmsCoreStoreEnv,
	type WithCmsQueryDb,
} from "../src/core-store";
import { PublicRestorePermits } from "../src/public-restore-permits";
import { readRecoveryAuthority } from "../src/cms-recovery-authority";
import { CmsOutboundProxy } from "../src/outbound-proxy";
import { sweepCmsRestorePermitLeases } from "../src/cms-restore-permit-leases";
import { runScheduledTenantWithPermit } from "../src/scheduled-restore-permits";
import {
	claimCmsCaptureCronPause,
	confirmCmsCaptureCronPause,
} from "@tedix/db/queries/cms-restore-fences/capture-cron-pauses";
import docsRuntime from "../../docs-runtime/src/index";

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
}));

for (const store of ["d1", "postgres"] as const) {
	describe(`CMS and docs entrypoints: ${store}`, () => {
		let db: DbClient;
		let env: CmsCoreStoreEnv;
		let close: () => void | Promise<void>;
		const closeScope = vi.fn(async () => {});
		beforeAll(async () => {
			let d1: D1Database;
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				d1 = createD1Facade(sqlite);
				db = createDbClient(d1);
				close = () => sqlite.close();
			} else {
				const fixture = await createMigratedPostgres();
				db = fixture.db;
				close = fixture.close;
				// Any accidental D1 access must fail on the Postgres path.
				d1 = {
					prepare() {
						throw new Error("Postgres request touched D1");
					},
				} as unknown as D1Database;
				factory.create.mockImplementation(() => ({ db, close: closeScope }));
			}
			env = { PLATFORM_DB: d1, CORE_STORE: store };
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org", slug: "example", name: "Example" });
			await db.insert(coreTable(db, cmsSites)).values({
				id: "site",
				organizationId: "org",
				slug: "example",
				name: "Example",
				canonicalUrl: "https://example.test",
			});
			await db.insert(coreTable(db, tenantBundles)).values({
				id: "bundle",
				slug: "example",
				version: 1,
				r2Prefix: "example/v1/",
				mainModule: "entry.js",
				modulesJson: ["entry.js"],
				etag: "v1",
				isActive: true,
				deployedAt: "2026-01-01T00:00:00.000Z",
			});
			await db.insert(coreTable(db, docsSites)).values({
				id: "docs",
				orgSlug: "example",
				slug: "handbook",
				title: "Handbook",
				description: "Example",
				canonicalUrl: "https://docs.example.test",
				sourceProvider: "github",
				status: "paused",
			});
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it("reads unique recovery authority and persists a site write through the selected store", async () => {
			await withCmsCoreStore(env, async () => {
				const recoveryEnv = { ...env, TENANT_BUNDLES: {} as R2Bucket };
				expect(await readRecoveryAuthority(recoveryEnv, "example")).toEqual({
					siteId: "site",
					bundle: { version: 1, etag: "v1" },
				});
				expect(await readRecoveryAuthority(recoveryEnv, "missing")).toBeNull();
				await setCmsSiteStatus(cmsQueryDb(env), "site", "paused");
				expect((await getCmsSiteBySlug(cmsDb(env), "example"))?.status).toBe(
					"paused",
				);
			});
			if (store === "postgres") expect(closeScope).toHaveBeenCalledTimes(1);
		});

		it("serves the docs registry result through the request scope", async () => {
			const response = await docsRuntime.fetch(
				new Request("https://handbook.docs.example.test/"),
				{
					DB: env.PLATFORM_DB,
					CORE_STORE: store,
					DOCS_BUILDS: {} as R2Bucket,
					ENVIRONMENT: "test",
					GIT_SHA: "test",
					DOCS_BASE_DOMAIN: "docs.example.test",
					DOCS_ROOT_SITE_SLUG: "",
					DOCS_HOST_ALIASES: "{}",
					DESCOPE_PROJECT_ID: "test",
					DESCOPE_BASE_URL: "https://auth.example.test",
				},
			);
			expect(response.status).toBe(503);
			expect(await response.text()).toBe("Documentation site is paused");
			if (store === "postgres") expect(closeScope).toHaveBeenCalledTimes(1);
		});
		if (store === "postgres")
			it("keeps the client open for a deferred permit release", async () => {
				vi.useFakeTimers();
				try {
					const closed = closeScope.mock.calls.length;
					const pending: Promise<unknown>[] = [];
					const ctx = {
						waitUntil: (promise: Promise<unknown>) =>
							void pending.push(promise),
					};
					const release = Promise.withResolvers<void>();
					await withCmsCoreStore(
						env,
						() => trackedCmsContext(ctx).waitUntil(release.promise),
						ctx.waitUntil,
					);
					await vi.advanceTimersByTimeAsync(10_000);
					expect(closeScope).toHaveBeenCalledTimes(closed);
					release.resolve();
					await vi.advanceTimersByTimeAsync(3_000);
					await Promise.all(pending);
					expect(closeScope).toHaveBeenCalledTimes(closed + 1);
				} finally {
					vi.useRealTimers();
				}
			});
		if (store === "postgres")
			it("releases an idle reservation after the originating Postgres pool closes", async () => {
				const expire = Promise.withResolvers<void>();
				const pending: Promise<unknown>[] = [];
				const opened = factory.create.mock.calls.length;
				const closed = closeScope.mock.calls.length;
				const scopedDb = Object.create(db) as DbClient;
				const leave = vi.fn(async (client) => {
					if (client === scopedDb) throw new Error("original pool closed");
					return true;
				});
				factory.create.mockReturnValueOnce({ db: scopedDb, close: closeScope });
				const pool = new PublicRestorePermits(
					{ enter: async () => true, leave },
					{ now: Date.now, schedule: (task) => expire.promise.then(task) },
				);
				const permit = {
					siteId: "site",
					slug: "example",
					restoreEpoch: 0,
					permitId: "deferred-release",
					kind: "outer" as const,
				};
				await withCmsCoreStore(env, async () => {
					const request = pool.forRequest(freshCmsQueryDb(env), (task) =>
						pending.push(task),
					);
					expect(await request.enter(cmsQueryDb(env), permit)).toBe(true);
					await request.leave(cmsQueryDb(env), permit);
				});
				expect(closeScope).toHaveBeenCalledTimes(closed + 1);
				expire.resolve();
				await Promise.all(pending);
				expect(leave).toHaveBeenCalledExactlyOnceWith(db, {
					...permit,
					kind: "nested",
				});
				expect(factory.create).toHaveBeenCalledTimes(opened + 2);
				expect(closeScope).toHaveBeenCalledTimes(closed + 2);
			});
		it("reads marketing routes inside the detached egress permit", async () => {
			const detached = new AsyncResource("restore-permit-rpc");
			const background: Promise<unknown>[] = [];
			const proxy = new CmsOutboundProxy(
				{
					props: { slug: "example", siteId: "site", restoreEpoch: 0 },
					waitUntil: (promise: Promise<unknown>) => background.push(promise),
				} as unknown as ConstructorParameters<typeof CmsOutboundProxy>[0],
				{
					...env,
					MARKETING_SITE_SLUG: "example",
					MARKETING_DOMAINS: "example.test",
					DB_DO: {
						getByName: () => ({
							runWithRestorePermit: (
								_identity: unknown,
								callback: () => Promise<void>,
							) => detached.runInAsyncScope(callback),
						}),
					},
				} as unknown as ConstructorParameters<typeof CmsOutboundProxy>[1],
			);
			try {
				const response = await proxy.fetch(
					new Request("https://example.test/health/"),
				);
				expect(await response.json()).toMatchObject({ status: "ok" });
			} finally {
				detached.emitDestroy();
				await Promise.all(background);
			}
		});
		it("opens a fresh scope inside detached Workflow callbacks", async () => {
			const detached = new AsyncResource("workflow-step");
			const step = {
				do(_name: string, callback: () => Promise<unknown>) {
					return detached.runInAsyncScope(callback);
				},
			} as unknown as WorkflowStep;
			try {
				await withCmsCoreStore(env, async () => {
					const wrapped = withCmsCoreStoreSteps(env, step);
					await wrapped.do("read-site", async () => {
						expect((await getCmsSiteBySlug(cmsDb(env), "example"))?.id).toBe(
							"site",
						);
						return true;
					});
				});
				if (store === "postgres") expect(closeScope).toHaveBeenCalledTimes(2);
			} finally {
				detached.emitDestroy();
			}
		});
	});
}

describe("CMS scheduled admission on migrated Postgres", () => {
	let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;
	const identity = { siteId: "scheduled", slug: "scheduled", restoreEpoch: 0 };
	const abort = vi.fn();
	const receipt = {
		put: vi.fn(async (_key: string, _body: string) => null),
		delete: vi.fn(async () => {}),
	};
	const storage = receipt as unknown as R2Bucket;
	const withDb: WithCmsQueryDb = (run) => run(fixture.db);
	const context = { withDb, waitUntil: (_task: Promise<unknown>) => {}, abort };

	beforeEach(async () => {
		abort.mockClear();
		receipt.put.mockClear();
		receipt.delete.mockClear();
		fixture = await createMigratedPostgres();
		const { db } = fixture;
		await db.insert(coreTable(db, organizations)).values({
			id: "scheduled-org",
			name: "Scheduled test organization",
			slug: "scheduled-org",
		});
		await db.insert(coreTable(db, cmsSites)).values({
			id: identity.siteId,
			slug: identity.slug,
			organizationId: "scheduled-org",
			name: "Scheduled test site",
			canonicalUrl: "https://scheduled.example.test",
		});
	}, 30_000);

	afterEach(async () => {
		await fixture?.close();
	});

	async function permits() {
		const { rows } = await fixture.engine.query(
			"SELECT kind, restore_epoch FROM cms_restore_permits WHERE site_id = $1",
			[identity.siteId],
		);
		return rows;
	}

	it("releases an acknowledged permit after the final response is lost", async () => {
		const error = new Error("final RPC response lost");
		await expect(
			runScheduledTenantWithPermit(
				fixture.db,
				storage,
				identity,
				{
					ready: async () => {},
					scheduled: async (complete) => {
						expect(await permits()).toEqual([
							{ kind: "scheduled", restore_epoch: 0 },
						]);
						await complete();
						throw error;
					},
				},
				context,
			),
		).rejects.toBe(error);
		expect(abort).not.toHaveBeenCalled();
		expect(receipt.put).toHaveBeenCalledOnce();
		expect(receipt.delete).toHaveBeenCalledWith(receipt.put.mock.calls[0]?.[0]);
		expect(await permits()).toEqual([]);
	});

	it("keeps an uncertain claim until expiry and refuses new schedules under a capture pause", async () => {
		const error = new Error("RPC disconnected");
		await expect(
			runScheduledTenantWithPermit(
				fixture.db,
				storage,
				identity,
				{
					ready: async () => {},
					scheduled: async () => {
						throw error;
					},
				},
				context,
			),
		).rejects.toBe(error);
		expect(abort).toHaveBeenCalledWith(error);
		expect(await permits()).toEqual([{ kind: "scheduled", restore_epoch: 0 }]);

		const capture = { ...identity, captureId: "capture" };
		await claimCmsCaptureCronPause(fixture.db, capture);
		expect(await confirmCmsCaptureCronPause(fixture.db, capture)).toBe(true);
		const scheduled = vi.fn();
		await expect(
			runScheduledTenantWithPermit(
				fixture.db,
				storage,
				identity,
				{
					ready: async () => {},
					scheduled,
				},
				context,
			),
		).resolves.toEqual({ admitted: false });
		expect(scheduled).not.toHaveBeenCalled();
		expect(await permits()).toEqual([{ kind: "scheduled", restore_epoch: 0 }]);

		await fixture.engine.query(
			"UPDATE cms_restore_permits SET entered_at = '2000-01-01' WHERE site_id = $1",
			[identity.siteId],
		);
		expect(await sweepCmsRestorePermitLeases(fixture.db, true)).toBe(1);
		expect(await permits()).toEqual([]);
	});
});
