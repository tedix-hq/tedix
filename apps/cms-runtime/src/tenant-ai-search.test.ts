import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { PublicRestorePermits } from "./public-restore-permits";
import { describe, expect, test, vi } from "vite-plus/test";
import {
	type CmsAiSearchAdmissionService,
	TenantAiSearch,
	type TenantAiSearchNamespace,
} from "./tenant-ai-search";
import { TENANT_AI_SEARCH_LOGICAL_NAME } from "./tenant-ai-search-policy";
import { CmsRestoreFenceUnavailableError } from "./tenant-restore-permit-queries";
import type { EmDashDB } from "./emdash-db";
// Load the Worker exports before the test pool resolves DB_DO.
import "./index";

const coordinators = (
	env as unknown as { DB_DO: DurableObjectNamespace<EmDashDB> }
).DB_DO;
/** A coordinator that admits every borrower; the shared-core permit paths run
 * against Postgres in test/tenant-ai-search.core-store.test.ts. */
const admittingDb = {
	idFromName: (name: string) => name,
	get: () => ({
		runWithRestorePermit: async (
			_identity: unknown,
			run: () => Promise<void>,
		) => run(),
	}),
} as unknown as DurableObjectNamespace;

function site() {
	const siteId = crypto.randomUUID();
	return {
		siteId,
		slug: `tenant-${siteId}`,
		instanceId: `instance-${siteId}`,
		restoreEpoch: 0,
	};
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
	identity: ReturnType<typeof site>,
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
		search,
	};
}

/** A fresh site with its AI Search entrypoint and pinned instance. */
async function tenant(
	options: {
		namespaceDb?: DurableObjectNamespace;
		api?: CmsAiSearchAdmissionService;
	} = {},
) {
	const identity = site();
	const service = provider();
	const entrypoint = facade(
		identity,
		service.namespace,
		options.namespaceDb,
		options.api,
	);
	const instance = entrypoint.get(TENANT_AI_SEARCH_LOGICAL_NAME);
	return { identity, service, entrypoint, instance };
}

describe("tenant AI Search restore permit", () => {
	test("serves local reads while remote admission waits and refuses a denied borrower", async () => {
		const { identity, service, instance } = await tenant();
		const coordinator = coordinators.get(
			coordinators.idFromName(identity.slug),
		);
		const entered = Promise.withResolvers<void>();
		const admission = Promise.withResolvers<boolean>();
		await runInDurableObject(coordinator, (object) => {
			Object.assign(object, {
				databasePermits: new PublicRestorePermits({
					enter: async () => {
						entered.resolve();
						return admission.promise;
					},
					leave: async () => true,
				}),
			});
		});
		const denied = expect(
			instance.items.upload("page", "body"),
		).rejects.toBeInstanceOf(CmsRestoreFenceUnavailableError);
		await entered.promise;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const read = await Promise.race([
				(async () => {
					// A fresh stub: the first was used inside runInDurableObject.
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
		} finally {
			clearTimeout(timer);
			admission.resolve(false);
			await denied;
		}
		expect(service.upload).not.toHaveBeenCalled();
	});

	test("coordinator failure denies writes but leaves read methods unchanged", async () => {
		const brokenDb = {
			idFromName: (name: string) => name,
			get: () => ({
				runWithRestorePermit: async () => {
					throw new Error("D1 unavailable");
				},
			}),
		} as unknown as DurableObjectNamespace;
		const { identity, service, instance } = await tenant({
			namespaceDb: brokenDb,
		});
		await expect(instance.info()).resolves.toEqual({ id: "instance" });
		await expect(instance.search({ query: "hello" })).resolves.toEqual({
			results: [],
		});
		await expect(instance.items.upload("page", "body")).rejects.toBeInstanceOf(
			CmsRestoreFenceUnavailableError,
		);
		expect(service.upload).not.toHaveBeenCalled();
		expect(service.get).toHaveBeenCalledWith(identity.instanceId);
	});
});

describe("tenant AI Search model admission", () => {
	test("admits and records an allowed organization's upload and query", async () => {
		const api = admissionService();
		const { identity, instance } = await tenant({
			api,
			namespaceDb: admittingDb,
		});
		await instance.items.upload("page", "body text");
		await instance.search({ query: "body" });
		expect(api.admitCmsAiSearch.mock.calls.map(([call]) => call)).toEqual([
			{ siteId: identity.siteId, operation: "index", inputCharacters: 9 },
			{ siteId: identity.siteId, operation: "query", inputCharacters: 4 },
		]);
		expect(
			api.recordCmsAiSearchUsage.mock.calls.map(([call]) => call.sent),
		).toEqual([true, true]);
	});

	test("sends nothing for a restricted organization", async () => {
		const api = admissionService();
		api.admitCmsAiSearch.mockRejectedValue(
			new Error("EU_PROVIDER_ROUTE_REQUIRED: not verified for EU processing"),
		);
		const { service, instance } = await tenant({ api });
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
