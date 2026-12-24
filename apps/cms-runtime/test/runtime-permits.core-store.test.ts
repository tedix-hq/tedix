/**
 * The shared-core (PLATFORM_DB) half of the mixed Workerd suites, run against
 * migrated Postgres. The Workerd suites keep the DB_DO tenant SQLite, Worker
 * Loader and RPC behaviour; this file runs the same site, fence, permit and
 * deprovision queries through the runtime code that issues them.
 */
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type { DbClient } from "@tedix/db/client";
import type { DbQueryClient } from "@tedix/db/query-client";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import {
	closeCmsRestoreFence,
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
	tenantBundles,
} from "../../../packages/db/src/schema-pg/core";
import { withCmsCoreStore, type CmsCoreStoreEnv } from "../src/core-store";
import {
	queryWithRestorePermit,
	runWithRestorePermit,
	type PermitContext,
} from "../src/emdash-permits";
import { PublicRestorePermits } from "../src/public-restore-permits";
import { withCmsRestoreResponsePermit } from "../src/tenant-restore-fence";
import {
	CmsRestoreFenceUnavailableError,
	leasedCmsRestorePermitQueries,
} from "../src/tenant-restore-permit-queries";
import { sweepCmsRestorePermitLeases } from "../src/cms-restore-permit-leases";
import { cmsRecoveryAdminResponse } from "../src/recovery-admin";
import { mediaBucketAdminResponse } from "../src/media-bucket-admin";
import { databaseRecoverAdminResponse } from "../src/database-recovery-admin";
import { lookupUniqueRecoveryBundle } from "../src/tenant-bundles";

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
const env = {
	CORE_STORE: "postgres",
	// Any accidental D1 access must fail on the Postgres path.
	PLATFORM_DB: {
		prepare() {
			throw new Error("Postgres request touched D1");
		},
	} as unknown as D1Database,
	CMS_INTERNAL_AUTH_TOKEN: "internal-secret",
} satisfies CmsCoreStoreEnv & Record<string, unknown>;

beforeAll(async () => {
	fixture = await createMigratedPostgres();
	db = fixture.db;
	factory.create.mockImplementation(() => ({ db, close: async () => {} }));
	await db
		.insert(organizations)
		.values({ id: "org", slug: "permits", name: "Permits" });
}, 30_000);
afterAll(async () => {
	await fixture?.close();
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

type Status = "active" | "paused" | "provisioning";
async function site(status: Status = "active") {
	const siteId = crypto.randomUUID();
	const identity = { siteId, slug: `tenant-${siteId}`, restoreEpoch: 0 };
	await db.insert(cmsSites).values({
		id: siteId,
		organizationId: "org",
		slug: identity.slug,
		name: "Tenant",
		status,
		canonicalUrl: `https://${identity.slug}.example.test`,
	});
	return identity;
}

async function permitRows(siteId: string) {
	const { rows } = await fixture.engine.query<{ id: string; kind: string }>(
		"SELECT id, kind FROM cms_restore_permits WHERE site_id = $1 ORDER BY id",
		[siteId],
	);
	return rows;
}

async function deprovisionReceipt(
	id: string,
	slug: string,
	status: "running" | "succeeded",
) {
	await fixture.engine.query(
		"INSERT INTO cms_deprovision_operations (id, organization_id, slug, status) VALUES ($1, 'org', $2, $3)",
		[id, slug, status],
	);
}

function fence(identity: { siteId: string; slug: string }) {
	return {
		...identity,
		generation: crypto.randomUUID(),
		captureId: crypto.randomUUID(),
	};
}

/** The DB_DO coordinator's permit methods, without its tenant SQLite. */
function coordinator(identity: { slug: string }) {
	let now = 0;
	const expiries: Array<{ at: number; task: () => Promise<void> }> = [];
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
			schedule: (task, delayMs) => {
				expiries.push({ at: now + delayMs, task });
				return Promise.resolve();
			},
		}),
		state: { databaseAdmission: Promise.resolve(), activeWrites: new Set() },
	} as unknown as PermitContext;
	return {
		object,
		async expire() {
			now += 10_100;
			for (const { at, task } of expiries.splice(0)) {
				expect(now).toBeGreaterThanOrEqual(at);
				await task();
			}
		},
	};
}

describe("DB_DO shared nested reservation on migrated Postgres", () => {
	test("successive writes on one site share one reservation until expiry", async () => {
		const identity = await site();
		const { object, expire } = coordinator(identity);
		const seen: Array<Awaited<ReturnType<typeof permitRows>>> = [];
		for (let write = 0; write < 2; write++)
			await runWithRestorePermit(object, identity, async () => {
				seen.push(await permitRows(identity.siteId));
			});
		expect(seen[0]).toEqual([
			{ id: expect.stringMatching(/^lease:v1:/), kind: "nested" },
		]);
		expect(seen[1]).toEqual(seen[0]);
		expect(await permitRows(identity.siteId)).toEqual(seen[0]);
		await expire();
		expect(await permitRows(identity.siteId)).toEqual([]);
	});

	test.each(["restore", "pause", "deprovision"] as const)(
		"%s before admission refuses the callback without a permit row",
		async (reason) => {
			const identity = await site();
			const other = await site();
			if (reason === "restore")
				expect(await closeCmsRestoreFence(queryDb(), fence(identity))).toBe(
					true,
				);
			else if (reason === "pause")
				await fixture.engine.query(
					"UPDATE cms_sites SET status = 'paused' WHERE id = $1",
					[identity.siteId],
				);
			else await deprovisionReceipt(identity.siteId, identity.slug, "running");
			const run = vi.fn(async () => {});
			await expect(
				runWithRestorePermit(coordinator(identity).object, identity, run),
			).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
			expect(run).not.toHaveBeenCalled();
			expect(await permitRows(identity.siteId)).toEqual([]);

			const isolated = coordinator(other);
			const otherRun = vi.fn(async () => {});
			await runWithRestorePermit(isolated.object, other, otherRun);
			expect(otherRun).toHaveBeenCalledOnce();
			await isolated.expire();
		},
	);

	test("a warm reservation refuses writes after a restore close and holds the drain until expiry", async () => {
		const identity = await site();
		const { object, expire } = coordinator(identity);
		await runWithRestorePermit(object, identity, async () => {});
		const closed = fence(identity);
		expect(await closeCmsRestoreFence(queryDb(), closed)).toBe(true);
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(false);

		const write = vi.fn(async () => {});
		await expect(
			runWithRestorePermit(object, identity, write),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		await expect(
			queryWithRestorePermit(
				object,
				identity,
				"DELETE FROM content",
				[],
				undefined,
				async () => ({ rows: [] }),
			),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		expect(write).not.toHaveBeenCalled();
		await expect(
			queryWithRestorePermit(
				object,
				identity,
				"SELECT title FROM content",
				[],
				undefined,
				async () => ({ rows: [{ title: "original" }] }),
			),
		).resolves.toEqual({ rows: [{ title: "original" }] });

		await expire();
		expect(await permitRows(identity.siteId)).toEqual([]);
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(true);
	});
});

test("renews a live outer stream lease, then sweeps its abandoned pull", async () => {
	const identity = await site();
	const abort = vi.fn();
	let source!: ReadableStreamDefaultController<Uint8Array>;
	const tasks: Promise<unknown>[] = [];
	const age = (seconds: number) =>
		fixture.engine.query(
			`UPDATE cms_restore_permits SET entered_at = to_char((CURRENT_TIMESTAMP - interval '${seconds} seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') WHERE site_id = $1`,
			[identity.siteId],
		);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	const result = await withCmsRestoreResponsePermit(
		queryDb(),
		identity,
		async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						source = controller;
					},
				}),
				{ headers: { "Content-Type": "text/event-stream" } },
			),
		leasedCmsRestorePermitQueries({
			withDb: (run) => run(queryDb()),
			waitUntil: (task) => tasks.push(task),
			abort,
		}),
		(run) => run(queryDb()),
	);
	if (!result.admitted) throw new Error("expected admission");
	expect(await permitRows(identity.siteId)).toEqual([]);
	const pending = result.value.body!.getReader().read();
	await vi.waitFor(async () =>
		expect(await permitRows(identity.siteId)).toEqual([
			{ id: expect.stringMatching(/^lease:v1:/), kind: "outer" },
		]),
	);
	await age(110);
	await vi.advanceTimersByTimeAsync(20_000);
	const { rows } = await fixture.engine.query<{ renewed: boolean }>(
		"SELECT entered_at > to_char((CURRENT_TIMESTAMP - interval '10 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS renewed FROM cms_restore_permits WHERE site_id = $1",
		[identity.siteId],
	);
	expect(rows).toEqual([{ renewed: true }]);
	expect(abort).not.toHaveBeenCalled();
	const closed = fence(identity);
	expect(await closeCmsRestoreFence(queryDb(), closed)).toBe(true);
	expect(await reconcileCmsRestoreOuterPermits(queryDb(), closed)).toBe(0);
	expect(await sweepCmsRestorePermitLeases(queryDb(), true)).toBe(0);
	expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(false);

	// Losing the isolate stops both renewal and finally.
	vi.clearAllTimers();
	await age(121);
	expect(await sweepCmsRestorePermitLeases(queryDb(), true)).toBe(1);
	expect(await permitRows(identity.siteId)).toEqual([]);
	expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(true);
	const rejected = expect(pending).rejects.toBeInstanceOf(
		CmsRestoreFenceUnavailableError,
	);
	source.enqueue(new Uint8Array([1]));
	await rejected;
	await Promise.all(tasks);
});

function adminRequest(path: string, slug: string, init: RequestInit = {}) {
	const url = new URL(`https://${slug}.cms.tedix.dev/_tedix/internal/${path}`);
	const headers = new Headers(init.headers);
	headers.set("X-Tedix-CMS-Internal-Auth", "internal-secret");
	return { slug, url, request: new Request(url, { ...init, headers }) };
}

function recoveryPurge(identity: { siteId: string; slug: string }) {
	const captureId = crypto.randomUUID();
	const prefix = `recovery/${identity.siteId}/${captureId}/`;
	const objects = new Map<string, string>([
		[
			`${prefix}control.json`,
			JSON.stringify({
				version: 1,
				...identity,
				captureId,
				createdAt: new Date().toISOString(),
				state: "verified",
			}),
		],
		[`${prefix}media/photo.png`, "private media"],
	]);
	let mediaDeleted: (() => Promise<void>) | undefined;
	const storage = {
		get: vi.fn(async (key: string) => {
			const value = objects.get(key);
			return value === undefined
				? null
				: { json: async () => JSON.parse(value) };
		}),
		put: vi.fn(async (key: string, value: string) => {
			objects.set(key, value);
			return {};
		}),
		delete: vi.fn(async (keys: string | string[]) => {
			for (const key of Array.isArray(keys) ? keys : [keys]) {
				if (key.endsWith("/media/photo.png")) await mediaDeleted?.();
				objects.delete(key);
			}
		}),
		list: vi.fn(async () => ({
			objects: [...objects.keys()]
				.filter((key) => key.startsWith(prefix))
				.map((key) => ({ key })),
		})),
	};
	const recoveryEnv = {
		...env,
		RECOVERY_STORAGE: storage,
		CMS_RECOVERY_WORKFLOW: {
			get: async () => {
				throw new Error("expired Workflow history");
			},
		},
	};
	return {
		objects,
		prefix,
		storage,
		onMediaDelete(callback: () => Promise<void>) {
			mediaDeleted = callback;
		},
		run: async () =>
			(
				await withCmsCoreStore(recoveryEnv, () =>
					cmsRecoveryAdminResponse({
						...adminRequest(
							`database-runtime/recovery-captures?siteId=${identity.siteId}&captureId=${captureId}`,
							identity.slug,
							{ method: "DELETE" },
						),
						env: recoveryEnv as never,
					}),
				)
			)?.status,
	};
}

describe("CMS recovery capture purge admission on migrated Postgres", () => {
	test("an archived site purges and an admitted purge drains before the fence releases", async () => {
		const archived = await site("paused");
		expect(await recoveryPurge(archived).run()).toBe(200);
		expect((await getCmsRestoreFenceState(queryDb(), archived)).inFlight).toBe(
			0,
		);

		const identity = await site();
		const purge = recoveryPurge(identity);
		const reached = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		purge.onMediaDelete(async () => {
			reached.resolve();
			await finish.promise;
		});
		const pending = purge.run();
		await reached.promise;
		expect((await getCmsRestoreFenceState(queryDb(), identity)).inFlight).toBe(
			1,
		);
		const closed = fence(identity);
		expect(await closeCmsRestoreFence(queryDb(), closed)).toBe(true);
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(false);
		finish.resolve();
		expect(await pending).toBe(200);
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(true);
	});

	test("a closed fence denies purge before recovery storage", async () => {
		const identity = await site();
		expect(await closeCmsRestoreFence(queryDb(), fence(identity))).toBe(true);
		await fixture.engine.query(
			"UPDATE cms_sites SET status = 'paused' WHERE id = $1",
			[identity.siteId],
		);
		const purge = recoveryPurge(identity);
		expect(await purge.run()).toBe(409);
		expect(purge.storage.get).not.toHaveBeenCalled();
		expect(purge.storage.delete).not.toHaveBeenCalled();
	});

	test("a removed site purges only with its succeeded deprovision receipt", async () => {
		const identity = {
			siteId: crypto.randomUUID(),
			slug: `old-${crypto.randomUUID()}`,
		};
		const missing = recoveryPurge(identity);
		expect(await missing.run()).toBe(409);
		expect(missing.storage.get).not.toHaveBeenCalled();
		await deprovisionReceipt(identity.siteId, identity.slug, "succeeded");
		// A new site reusing the slug does not revoke the old site's receipt.
		await db.insert(cmsSites).values({
			id: crypto.randomUUID(),
			organizationId: "org",
			slug: identity.slug,
			name: "Successor",
			canonicalUrl: "https://successor.example.test",
		});
		const purge = recoveryPurge(identity);
		expect(await purge.run()).toBe(200);
		expect([...purge.objects.keys()]).toEqual([`${purge.prefix}control.json`]);
	});
});

describe("CMS media bucket administration on migrated Postgres", () => {
	function media(
		identity: { siteId: string; slug: string },
		method: "POST" | "DELETE",
		headers: Record<string, string> = {},
	) {
		return withCmsCoreStore(env, () =>
			mediaBucketAdminResponse({
				accountId: "account",
				r2Token: "r2-token",
				...adminRequest("media-bucket", identity.slug, {
					method,
					headers: { "X-Tedix-CMS-Site-Id": identity.siteId, ...headers },
				}),
				env: env as never,
			}),
		);
	}
	const provision = (
		identity: { siteId: string; slug: string },
		intent: "create" | "repair",
	) => media(identity, "POST", { "X-Tedix-CMS-Media-Intent": intent });

	test("deletion requires the paused site's exact running deprovision receipt", async () => {
		const identity = await site("paused");
		const fetch = vi.fn(async (input: string) =>
			Response.json({
				success: true,
				result: input.endsWith("/objects?per_page=1000") ? [] : {},
				errors: [],
			}),
		);
		vi.stubGlobal("fetch", fetch);
		const status = async () => (await media(identity, "DELETE"))?.status;
		expect(await status()).toBe(409);
		expect(
			(await media({ ...identity, siteId: crypto.randomUUID() }, "DELETE"))
				?.status,
		).toBe(409);
		await deprovisionReceipt(identity.siteId, "different-slug", "running");
		expect(await status()).toBe(409);
		await fixture.engine.query(
			"UPDATE cms_deprovision_operations SET slug = $1, status = 'queued' WHERE id = $2",
			[identity.slug, identity.siteId],
		);
		expect(await status()).toBe(409);
		expect(fetch).not.toHaveBeenCalled();
		await fixture.engine.query(
			"UPDATE cms_deprovision_operations SET status = 'running' WHERE id = $1",
			[identity.siteId],
		);
		expect(await (await media(identity, "DELETE"))?.json()).toMatchObject({
			success: true,
			deleted: true,
		});
	});

	test("creation holds the provisioning permit until R2 returns", async () => {
		const identity = await site("provisioning");
		const finish = Promise.withResolvers<void>();
		let created = false;
		const fetch = vi.fn(async (_input: string, init?: RequestInit) => {
			if (init?.method === "POST") {
				await finish.promise;
				created = true;
				return Response.json({ success: true, result: {}, errors: [] });
			}
			return created
				? Response.json({
						success: true,
						result: { name: "bucket" },
						errors: [],
					})
				: Response.json(
						{ success: false, result: null, errors: [{ message: "missing" }] },
						{ status: 404 },
					);
		});
		vi.stubGlobal("fetch", fetch);
		const pending = provision(identity, "create");
		await vi.waitFor(async () => {
			expect(fetch.mock.calls.at(-1)?.[1]?.method).toBe("POST");
			expect(
				(await getCmsRestoreFenceState(queryDb(), identity)).inFlight,
			).toBe(1);
		});
		finish.resolve();
		expect(await (await pending)?.json()).toMatchObject({
			exists: true,
			created: true,
		});
		expect((await getCmsRestoreFenceState(queryDb(), identity)).inFlight).toBe(
			0,
		);
	});

	test("a repair drains before the fence releases and a closed site denies another repair", async () => {
		const identity = await site();
		const finish = Promise.withResolvers<void>();
		const fetch = vi.fn(async () => {
			await finish.promise;
			return Response.json({ success: true, result: {}, errors: [] });
		});
		vi.stubGlobal("fetch", fetch);
		const pending = provision(identity, "repair");
		await vi.waitFor(async () => {
			expect(fetch).toHaveBeenCalledOnce();
			expect(
				(await getCmsRestoreFenceState(queryDb(), identity)).inFlight,
			).toBe(1);
		});
		const closed = fence(identity);
		expect(await closeCmsRestoreFence(queryDb(), closed)).toBe(true);
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(false);
		expect((await provision(identity, "repair"))?.status).toBe(503);
		expect(fetch).toHaveBeenCalledOnce();
		finish.resolve();
		expect((await pending)?.status).toBe(200);
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(true);
	});

	test.each([
		[
			"definite rejection",
			"create",
			0,
			() =>
				Response.json(
					{ success: false, result: null, errors: [{ message: "denied" }] },
					{ status: 403 },
				),
		],
		[
			"lost connection",
			"repair",
			1,
			() => {
				throw new Error("connection reset");
			},
		],
		["invalid JSON", "create", 1, () => new Response("incomplete JSON")],
		["unrecognized response", "create", 1, () => Response.json({})],
	] as const)(
		"%s during R2 %s leaves %i in-flight permit(s)",
		async (_reason, intent, inFlight, createResponse) => {
			const identity = await site(
				intent === "create" ? "provisioning" : "active",
			);
			const fetch = vi.fn(async (_input: string, init?: RequestInit) =>
				init?.method === "POST"
					? createResponse()
					: Response.json(
							{
								success: false,
								result: null,
								errors: [{ message: "missing" }],
							},
							{ status: 404 },
						),
			);
			vi.stubGlobal("fetch", fetch);
			expect((await provision(identity, intent))?.status).toBe(502);
			expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
				true,
			);
			expect(
				(await getCmsRestoreFenceState(queryDb(), identity)).inFlight,
			).toBe(inFlight);
		},
	);

	test("provider failure releases a repair permit while another site stays fenced", async () => {
		const identity = await site();
		const other = await site();
		const closed = fence(other);
		expect(await closeCmsRestoreFence(queryDb(), closed)).toBe(true);
		const fetch = vi
			.fn()
			.mockResolvedValue(
				Response.json(
					{ success: false, result: null, errors: [{ message: "failed" }] },
					{ status: 500 },
				),
			);
		vi.stubGlobal("fetch", fetch);
		expect((await provision(identity, "repair"))?.status).toBe(502);
		expect((await getCmsRestoreFenceState(queryDb(), identity)).inFlight).toBe(
			0,
		);
		expect((await provision(other, "repair"))?.status).toBe(503);
		expect(fetch).toHaveBeenCalledOnce();
		expect(await releaseCmsRestoreFence(queryDb(), closed)).toBe(true);
	});
});

test("recovery bundle lookup rejects duplicate active rows", async () => {
	const slug = `bundle-${crypto.randomUUID()}`;
	const bundle = (version: number, etag: string) => ({
		id: `${slug}-${version}`,
		slug,
		version,
		r2Prefix: `${slug}/v${version}/`,
		mainModule: "entry.js",
		modulesJson: ["entry.js"],
		etag,
		isActive: true,
		deployedAt: "2026-01-01T00:00:00.000Z",
	});
	await db.insert(tenantBundles).values([bundle(83, "old"), bundle(84, "new")]);
	const lookup = () =>
		withCmsCoreStore(env, () => lookupUniqueRecoveryBundle(env as never, slug));
	expect(await lookup()).toBeNull();
	await fixture.engine.query(
		"UPDATE tenant_bundles SET is_active = false WHERE id = $1",
		[`${slug}-83`],
	);
	expect(await lookup()).toEqual({ slug, version: 84, etag: "new" });
});

test("rewinds an emptied tenant object to before its latest finished deprovision", async () => {
	const slug = `recover-${crypto.randomUUID()}`;
	let rows: unknown[] = [];
	const restoreTenantDataAt = vi.fn(async () => {
		rows = [{ name: "ec_posts" }];
		throw new Error("Durable Object reset");
	});
	const stub = { restoreTenantDataAt, query: async () => ({ rows }) };
	const recoverEnv = {
		...env,
		DB_DO: { idFromName: (name: string) => name, get: () => stub },
	};
	const recover = () =>
		withCmsCoreStore(recoverEnv, () =>
			databaseRecoverAdminResponse({
				...adminRequest("database-runtime/recover-deleted", slug, {
					method: "POST",
				}),
				env: recoverEnv as never,
			}),
		);
	expect((await recover())?.status).toBe(409);
	for (const [createdAt, status] of [
		["2026-01-01 00:00:00", "succeeded"],
		["2026-01-02 03:04:05", "succeeded"],
		["2026-01-03 00:00:00", "failed"],
	])
		await fixture.engine.query(
			"INSERT INTO cms_deprovision_operations (id, organization_id, slug, status, created_at) VALUES ($1, 'org', $2, $3, $4)",
			[crypto.randomUUID(), slug, status, createdAt],
		);
	const recovered = await recover();
	expect(await recovered?.json()).toMatchObject({
		restoredTo: "2026-01-02T03:03:05.000Z",
		storageState: "present",
	});
	expect(restoreTenantDataAt).toHaveBeenCalledExactlyOnceWith(
		Date.UTC(2026, 0, 2, 3, 3, 5),
	);
	expect((await recover())?.status).toBe(409);
	expect(restoreTenantDataAt).toHaveBeenCalledOnce();
});
