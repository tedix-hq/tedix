import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { PublicRestorePermits } from "./public-restore-permits";
import {
	afterEach,
	beforeAll,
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
} from "@tedix/db/queries/cms-restore-fences/fences";
import {
	type CmsAiSearchAdmissionService,
	TenantAiSearch,
	type TenantAiSearchNamespace,
} from "./tenant-ai-search";
import { TENANT_AI_SEARCH_LOGICAL_NAME } from "./tenant-ai-search-policy";
import { CmsRestoreFenceUnavailableError } from "./tenant-restore-fence";
import type { EmDashDB } from "./emdash-db";
// Load the Worker exports before the test pool resolves DB_DO.
import "./index";

const platformD1 = (env as unknown as { PLATFORM_DB: D1Database }).PLATFORM_DB;
const db = createDbQueryClient(platformD1);
const coordinators = (
	env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
).DB_DO;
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
});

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

async function site() {
	const siteId = crypto.randomUUID();
	const slug = `tenant-${siteId}`;
	await platformD1
		.prepare("INSERT INTO cms_sites (id, slug, status) VALUES (?, ?, 'active')")
		.bind(siteId, slug)
		.run();
	const coordinator = coordinators.get(coordinators.idFromName(slug));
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
	return { siteId, slug, instanceId: `instance-${siteId}`, restoreEpoch: 0 };
}

/** The API's admission for an organization whose route is allowed. */
function admissionService() {
	return {
		admitCmsAiSearch: vi.fn(
			async (input: { operation: "index" | "query" }) => ({
				organizationId: "org-fictional",
				surface:
					input.operation === "index"
						? ("cms_ai_search_index" as const)
						: ("cms_ai_search_query" as const),
				model: "@cf/qwen/qwen3-vl-embedding-2b",
				payer: "tedix" as const,
				executionId: "5eed0040-0000-4000-8000-0000000000e3",
				billingReservationId: "hold-3",
			}),
		),
		recordCmsAiSearchUsage: vi.fn(
			async (_input: { sent: boolean }): Promise<void> => undefined,
		),
	} satisfies CmsAiSearchAdmissionService;
}

function facade(
	identity: Awaited<ReturnType<typeof site>>,
	namespace: TenantAiSearchNamespace,
	namespaceDb: DurableObjectNamespace = coordinators,
	api: CmsAiSearchAdmissionService = admissionService(),
): TenantAiSearch {
	const coordinator = namespaceDb.get(
		namespaceDb.idFromName(identity.slug),
	) as unknown as Pick<EmDashDB, "runWithRestorePermit">;
	return Object.assign(Object.create(TenantAiSearch.prototype), {
		ctx: { props: identity },
		env: {
			AI_SEARCH: namespace,
			API_SERVICE: api,
			DB_DO: {
				idFromName: (name: string) => namespaceDb.idFromName(name),
				get: () => ({
					runWithRestorePermit: (
						...args: Parameters<EmDashDB["runWithRestorePermit"]>
					) => {
						return coordinator.runWithRestorePermit(...args);
					},
				}),
			},
		},
	}) as TenantAiSearch;
}

function provider() {
	const upload = vi.fn().mockResolvedValue({ id: "item-1" });
	const remove = vi.fn().mockResolvedValue(undefined);
	const update = vi.fn().mockResolvedValue({ updated: true });
	const info = vi.fn().mockResolvedValue({ id: "instance" });
	const search = vi.fn().mockResolvedValue({ results: [] });
	const instance = { info, update, search, items: { upload, delete: remove } };
	const get = vi.fn().mockReturnValue(instance);
	const create = vi.fn().mockResolvedValue(instance);
	return {
		namespace: { get, create },
		get,
		create,
		upload,
		remove,
		update,
		info,
		search,
	};
}

describe("tenant AI Search restore permit", () => {
	test("serves local reads while remote admission waits and refuses a denied borrower", async () => {
		const identity = await site();
		const coordinator = coordinators.get(
			coordinators.idFromName(identity.slug),
		);
		const entered = Promise.withResolvers<void>();
		const admission = Promise.withResolvers<boolean>();
		await runInDurableObject(coordinator, (instance) => {
			Object.assign(instance, {
				databasePermits: new PublicRestorePermits({
					enter: async () => {
						entered.resolve();
						return admission.promise;
					},
					leave: async () => true,
				}),
			});
		});
		const service = provider();
		const pending = facade(identity, service.namespace)
			.get(TENANT_AI_SEARCH_LOGICAL_NAME)
			.items.upload("page", "body");
		const denied = expect(pending).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		await entered.promise;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const read = await Promise.race([
				(async () => {
					await coordinators
						.get(coordinators.idFromName(identity.slug))
						.query("SELECT 1 AS ready");
					return true;
				})(),
				new Promise<false>((resolve) => {
					timer = setTimeout(() => resolve(false), 500);
				}),
			]);
			expect(read).toBe(true);
			expect(service.upload).not.toHaveBeenCalled();
		} finally {
			clearTimeout(timer);
			admission.resolve(false);
			await denied;
		}
		expect(service.upload).not.toHaveBeenCalled();
	});

	test("drains a delayed item upload, then denies writes on a closed site", async () => {
		const identity = await site();
		const service = provider();
		let finish!: (value: { id: string }) => void;
		service.upload.mockImplementationOnce(
			() => new Promise<{ id: string }>((resolve) => (finish = resolve)),
		);
		const entrypoint = facade(identity, service.namespace);
		const instance = entrypoint.get(TENANT_AI_SEARCH_LOGICAL_NAME);
		const pending = instance.items.upload("page", "body");
		await vi.waitFor(() => expect(service.upload).toHaveBeenCalledOnce());
		await vi.waitFor(
			async () =>
				expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1),
			{ timeout: 10_000 },
		);
		const fence = { ...identity, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(false);
		await reservationExpiry();
		await expect(instance.items.delete("item-1")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		await expect(
			instance.update({ custom_metadata: {} }),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		await expect(
			entrypoint.create({ id: TENANT_AI_SEARCH_LOGICAL_NAME }),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		expect(service.remove).not.toHaveBeenCalled();
		expect(service.update).not.toHaveBeenCalled();
		expect(service.create).not.toHaveBeenCalled();
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(1);
		finish({ id: "item-1" });
		await expect(pending).resolves.toEqual({ id: "item-1" });
		expect((await getCmsRestoreFenceState(db, identity)).inFlight).toBe(0);
		expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
		await expect(instance.items.delete("item-1")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		const currentEpoch = await getCmsRestoreEpoch(db, identity);
		expect(currentEpoch).toBe(1);
		const fresh = facade(
			{ ...identity, restoreEpoch: currentEpoch! },
			service.namespace,
		);
		await expect(
			fresh.get(TENANT_AI_SEARCH_LOGICAL_NAME).items.delete("item-1"),
		).resolves.toBeUndefined();
		expect(service.remove).toHaveBeenCalledWith("item-1");
	}, 20_000);

	test("releases a failed provider call and isolates another site", async () => {
		const closedIdentity = await site();
		const openIdentity = await site();
		const fence = { ...closedIdentity, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(db, fence)).toBe(true);
		const service = provider();
		service.upload.mockRejectedValueOnce(new Error("AI Search failed"));
		const open = facade(openIdentity, service.namespace);
		const instance = open.get(TENANT_AI_SEARCH_LOGICAL_NAME);
		await expect(instance.items.upload("page", "body")).rejects.toThrow(
			"AI Search failed",
		);
		await reservationExpiry();
		expect((await getCmsRestoreFenceState(db, openIdentity)).inFlight).toBe(0);
		await expect(
			open.create({ id: TENANT_AI_SEARCH_LOGICAL_NAME }),
		).resolves.toBeDefined();
		await expect(instance.update({ custom_metadata: {} })).resolves.toEqual({
			updated: true,
		});
		expect(await releaseCmsRestoreFence(db, fence)).toBe(true);
	}, 20_000);

	test("coordinator failure denies writes but leaves read methods unchanged", async () => {
		const identity = await site();
		const service = provider();
		const brokenDb = {
			idFromName: (name: string) => name,
			get: () => ({
				runWithRestorePermit: async () => {
					throw new Error("D1 unavailable");
				},
			}),
		} as unknown as DurableObjectNamespace;
		const entrypoint = facade(identity, service.namespace, brokenDb);
		const instance = entrypoint.get(TENANT_AI_SEARCH_LOGICAL_NAME);
		await expect(instance.info()).resolves.toEqual({ id: "instance" });
		await expect(instance.search({ query: "hello" })).resolves.toEqual({
			results: [],
		});
		await expect(instance.items.upload("page", "body")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		await expect(instance.items.delete("item-1")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		await expect(
			instance.update({ custom_metadata: {} }),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		await expect(
			entrypoint.create({ id: TENANT_AI_SEARCH_LOGICAL_NAME }),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		expect(service.upload).not.toHaveBeenCalled();
		expect(service.remove).not.toHaveBeenCalled();
		expect(service.update).not.toHaveBeenCalled();
		expect(service.create).not.toHaveBeenCalled();
		expect(service.get).toHaveBeenCalledWith(identity.instanceId);
	});
	test("all mutations borrow one reservation without per-call D1 rows", async () => {
		const identity = await site();
		const service = provider();
		const entrypoint = facade(identity, service.namespace);
		const instance = await entrypoint.create({
			id: TENANT_AI_SEARCH_LOGICAL_NAME,
		});
		const rows = () =>
			platformD1
				.prepare("SELECT id FROM cms_restore_permits WHERE site_id = ?")
				.bind(identity.siteId)
				.all();
		const reserved = await rows();
		expect(reserved.results).toHaveLength(1);
		for (const operation of [
			() => instance.items.upload("page", "body"),
			() => instance.items.delete("item-1"),
			() => instance.update({ custom_metadata: {} }),
		]) {
			await operation();
			expect((await rows()).results).toEqual(reserved.results);
		}
		for (const call of [
			service.create,
			service.upload,
			service.remove,
			service.update,
		])
			expect(call).toHaveBeenCalledOnce();
	});

	test("pause refuses every AI Search mutation", async () => {
		const identity = await site();
		const service = provider();
		const entrypoint = facade(identity, service.namespace);
		const instance = entrypoint.get(TENANT_AI_SEARCH_LOGICAL_NAME);
		await platformD1
			.prepare("UPDATE cms_sites SET status = 'paused' WHERE id = ?")
			.bind(identity.siteId)
			.run();
		for (const operation of [
			() => entrypoint.create({ id: TENANT_AI_SEARCH_LOGICAL_NAME }),
			() => instance.items.upload("page", "body"),
			() => instance.items.delete("item-1"),
			() => instance.update({ custom_metadata: {} }),
		])
			await expect(operation()).rejects.toBeInstanceOf(
				CmsRestoreFenceUnavailableError,
			);
		for (const call of [
			service.create,
			service.upload,
			service.remove,
			service.update,
		])
			expect(call).not.toHaveBeenCalled();
	});
});

describe("tenant AI Search model admission", () => {
	test("admits and records an allowed organization's upload and query", async () => {
		const identity = await site();
		const service = provider();
		const api = admissionService();
		const instance = facade(identity, service.namespace, coordinators, api).get(
			TENANT_AI_SEARCH_LOGICAL_NAME,
		);
		await instance.items.upload("page", "body text");
		await instance.search({ query: "body" });
		expect(service.upload).toHaveBeenCalledOnce();
		expect(service.search).toHaveBeenCalledOnce();
		expect(api.admitCmsAiSearch.mock.calls.map(([call]) => call)).toEqual([
			{ siteId: identity.siteId, operation: "index", inputCharacters: 9 },
			{ siteId: identity.siteId, operation: "query", inputCharacters: 4 },
		]);
		expect(
			api.recordCmsAiSearchUsage.mock.calls.map(([call]) => call.sent),
		).toEqual([true, true]);
	});

	test("sends nothing for a restricted organization", async () => {
		const identity = await site();
		const service = provider();
		const api = admissionService();
		api.admitCmsAiSearch.mockRejectedValue(
			new Error("EU_PROVIDER_ROUTE_REQUIRED: not verified for EU processing"),
		);
		const instance = facade(identity, service.namespace, coordinators, api).get(
			TENANT_AI_SEARCH_LOGICAL_NAME,
		);
		await expect(instance.items.upload("page", "body")).rejects.toThrow(
			"EU_PROVIDER_ROUTE_REQUIRED",
		);
		await expect(instance.search({ query: "body" })).rejects.toThrow(
			"EU_PROVIDER_ROUTE_REQUIRED",
		);
		expect(service.upload).not.toHaveBeenCalled();
		expect(service.search).not.toHaveBeenCalled();
		expect(api.recordCmsAiSearchUsage).not.toHaveBeenCalled();
	});
});
