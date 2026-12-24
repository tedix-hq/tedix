/**
 * The shared-core half of src/tenant-ai-search.test.ts, run against migrated
 * Postgres: AI Search mutations borrow the site coordinator's nested
 * reservation, which a restore, pause or new epoch must respect.
 */
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type { DbClient } from "@tedix/db/client";
import type { DbQueryClient } from "@tedix/db/query-client";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import {
	closeCmsRestoreFence,
	getCmsRestoreEpoch,
	getCmsRestoreFenceState,
	releaseCmsRestoreFence,
} from "@tedix/db/queries/cms-restore-fences/fences";
import {
	afterAll,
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
	runWithRestorePermit,
	type PermitContext,
} from "../src/emdash-permits";
import { PublicRestorePermits } from "../src/public-restore-permits";
import {
	type CmsAiSearchAdmissionService,
	TenantAiSearch,
} from "../src/tenant-ai-search";
import { TENANT_AI_SEARCH_LOGICAL_NAME } from "../src/tenant-ai-search-policy";
import {
	CmsRestoreFenceUnavailableError,
	type CmsRestoreFenceIdentity,
} from "../src/tenant-restore-permit-queries";

const factory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@tedix/db/core-store/client", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: (env: CoreStoreEnv) => factory.create(env),
}));
vi.mock("cloudflare:workers", () => ({
	RpcTarget: class {},
	WorkerEntrypoint: class {},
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
};

beforeAll(async () => {
	fixture = await createMigratedPostgres();
	db = fixture.db;
	factory.create.mockImplementation(() => ({ db, close: async () => {} }));
	await db
		.insert(organizations)
		.values({ id: "org", slug: "ai-search", name: "AI Search" });
}, 30_000);
afterAll(async () => {
	await fixture?.close();
});

async function site() {
	const siteId = crypto.randomUUID();
	const slug = `tenant-${siteId}`;
	await db.insert(cmsSites).values({
		id: siteId,
		organizationId: "org",
		slug,
		name: "Tenant",
		status: "active",
		canonicalUrl: `https://${slug}.example.test`,
	});
	return { siteId, slug, instanceId: `instance-${siteId}`, restoreEpoch: 0 };
}

/** The site's DB_DO coordinator permit methods, without its tenant SQLite. */
function coordinator(slug: string) {
	let now = 0;
	const expiries: Array<() => Promise<void>> = [];
	const object = {
		ctx: {
			id: { toString: () => slug },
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
	return {
		object,
		async expire() {
			now += 10_100;
			for (const task of expiries.splice(0)) await task();
		},
	};
}

function provider() {
	const upload = vi.fn().mockResolvedValue({ id: "item-1" });
	const remove = vi.fn().mockResolvedValue(undefined);
	const update = vi.fn().mockResolvedValue({ updated: true });
	const instance = {
		info: vi.fn(),
		update,
		search: vi.fn(),
		items: { upload, delete: remove },
	};
	const create = vi.fn().mockResolvedValue(instance);
	return {
		namespace: { get: () => instance, create },
		create,
		upload,
		remove,
		update,
	};
}

const admission = {
	admitCmsAiSearch: async () => ({
		organizationId: "org",
		surface: "cms_ai_search_index" as const,
		model: "@cf/qwen/qwen3-vl-embedding-2b",
		payer: "tedix" as const,
		executionId: "5eed0040-0000-4000-8000-0000000000e3",
		billingReservationId: "hold-3",
	}),
	recordCmsAiSearchUsage: async () => {},
} satisfies CmsAiSearchAdmissionService;

function facade(
	identity: Awaited<ReturnType<typeof site>>,
	namespace: ReturnType<typeof provider>["namespace"],
	permits: PermitContext,
) {
	return Object.assign(Object.create(TenantAiSearch.prototype), {
		ctx: { props: identity },
		env: {
			AI_SEARCH: namespace,
			API_SERVICE: admission,
			DB_DO: {
				idFromName: (name: string) => name,
				get: () => ({
					runWithRestorePermit: (
						permitIdentity: CmsRestoreFenceIdentity,
						run: () => Promise<void>,
					) => runWithRestorePermit(permits, permitIdentity, run),
				}),
			},
		},
	}) as TenantAiSearch;
}

async function tenant() {
	const identity = await site();
	const service = provider();
	const permits = coordinator(identity.slug);
	const entrypoint = facade(identity, service.namespace, permits.object);
	const instance = entrypoint.get(TENANT_AI_SEARCH_LOGICAL_NAME);
	return { identity, service, permits, entrypoint, instance };
}

async function permitRows(siteId: string) {
	const { rows } = await fixture.engine.query<{ id: string }>(
		"SELECT id FROM cms_restore_permits WHERE site_id = $1 ORDER BY id",
		[siteId],
	);
	return rows;
}

describe("tenant AI Search restore permit on migrated Postgres", () => {
	test("all mutations borrow one reservation, then a pause refuses every one", async () => {
		const { identity, service, entrypoint } = await tenant();
		const instance = await entrypoint.create({
			id: TENANT_AI_SEARCH_LOGICAL_NAME,
		});
		const reserved = await permitRows(identity.siteId);
		expect(reserved).toHaveLength(1);
		await instance.items.upload("page", "body");
		await instance.items.delete("item-1");
		await instance.update({ custom_metadata: {} });
		expect(await permitRows(identity.siteId)).toEqual(reserved);

		await fixture.engine.query(
			"UPDATE cms_sites SET status = 'paused' WHERE id = $1",
			[identity.siteId],
		);
		for (const call of [
			service.create,
			service.upload,
			service.remove,
			service.update,
		])
			call.mockClear();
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

	test("drains a delayed item upload, then denies writes on a closed site", async () => {
		const { identity, service, permits, instance } = await tenant();
		let finish!: (value: { id: string }) => void;
		service.upload.mockImplementationOnce(
			() => new Promise<{ id: string }>((resolve) => (finish = resolve)),
		);
		const pending = instance.items.upload("page", "body");
		await vi.waitFor(() => expect(service.upload).toHaveBeenCalledOnce());
		expect((await getCmsRestoreFenceState(queryDb(), identity)).inFlight).toBe(
			1,
		);
		const fence = { ...identity, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(queryDb(), fence)).toBe(true);
		expect(await releaseCmsRestoreFence(queryDb(), fence)).toBe(false);
		await permits.expire();
		await expect(instance.items.delete("item-1")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		expect(service.remove).not.toHaveBeenCalled();
		finish({ id: "item-1" });
		await expect(pending).resolves.toEqual({ id: "item-1" });
		expect((await getCmsRestoreFenceState(queryDb(), identity)).inFlight).toBe(
			0,
		);
		expect(await releaseCmsRestoreFence(queryDb(), fence)).toBe(true);
		await expect(instance.items.delete("item-1")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		const currentEpoch = await getCmsRestoreEpoch(queryDb(), identity);
		expect(currentEpoch).toBe(1);
		const fresh = facade(
			{ ...identity, restoreEpoch: currentEpoch! },
			service.namespace,
			permits.object,
		);
		await fresh.get(TENANT_AI_SEARCH_LOGICAL_NAME).items.delete("item-1");
		expect(service.remove).toHaveBeenCalledWith("item-1");
	});

	test("releases a failed provider call and isolates another site", async () => {
		const closedIdentity = await site();
		const fence = { ...closedIdentity, generation: "g1", captureId: "c1" };
		expect(await closeCmsRestoreFence(queryDb(), fence)).toBe(true);
		const { identity, service, permits, entrypoint, instance } = await tenant();
		service.upload.mockRejectedValueOnce(new Error("AI Search failed"));
		await expect(instance.items.upload("page", "body")).rejects.toThrow(
			"AI Search failed",
		);
		await permits.expire();
		expect((await getCmsRestoreFenceState(queryDb(), identity)).inFlight).toBe(
			0,
		);
		await entrypoint.create({ id: TENANT_AI_SEARCH_LOGICAL_NAME });
		await expect(instance.update({ custom_metadata: {} })).resolves.toEqual({
			updated: true,
		});
		expect(await releaseCmsRestoreFence(queryDb(), fence)).toBe(true);
	});
});
