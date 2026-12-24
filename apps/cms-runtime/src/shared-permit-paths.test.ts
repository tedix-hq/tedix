import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { PublicRestorePermits } from "./public-restore-permits";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import type { EmDashDB } from "./emdash-db";

const mocks = vi.hoisted(() => ({
	site: vi.fn(),
	contact: vi.fn(),
	closed: new Set<string>(),
}));
vi.mock("@tedix/db/queries/cms-sites/records", async (original) => ({
	...(await original<object>()),
	getCmsSiteBySlug: mocks.site,
}));
vi.mock("./marketing", async (original) => ({
	...(await original<object>()),
	marketingResponse: mocks.contact,
}));
// The permit ledger is Postgres-only; test/runtime-permits.core-store.test.ts
// covers its rows. Here a closed site refuses every new permit.
vi.mock("@tedix/db/queries/cms-restore-fences/permits", async (original) => ({
	...(await original<object>()),
	enterCmsRestorePermit: vi.fn(
		async (_db: unknown, permit: { siteId: string }) =>
			!mocks.closed.has(permit.siteId),
	),
	leaveCmsRestorePermit: vi.fn(async () => true),
	checkCmsRestoreWriteAdmission: vi.fn(
		async (_db: unknown, identity: { siteId: string }) =>
			!mocks.closed.has(identity.siteId),
	),
}));
vi.mock("@tedix/db/queries/cms-restore-fences/leases", async (original) => ({
	...(await original<object>()),
	deleteExpiredCmsRestorePermitLeases: vi.fn(async () => 0),
}));
import { enterCmsRestorePermit } from "@tedix/db/queries/cms-restore-fences/permits";
import worker from "./index";

const namespace = (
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
}, 20_000);
beforeEach(() => {
	vi.mocked(enterCmsRestorePermit).mockClear();
	mocks.contact
		.mockReset()
		.mockImplementation(async () => new Response("accepted", { status: 202 }));
});

async function fixture(closeBeforeBorrow = false) {
	const siteId = crypto.randomUUID();
	const identity = { siteId, slug: `tenant-${siteId}`, restoreEpoch: 0 };
	mocks.site.mockResolvedValue({
		id: siteId,
		slug: identity.slug,
		restoreEpoch: 0,
	});
	const coordinator = namespace.get(namespace.idFromName(identity.slug));
	await runInDurableObject(coordinator, (instance) => {
		Object.assign(instance, {
			databasePermits: new PublicRestorePermits(
				undefined,
				clockFor(coordinator),
			),
		});
	});
	const borrow = vi.fn(
		async (...args: Parameters<EmDashDB["runWithRestorePermit"]>) => {
			if (closeBeforeBorrow) mocks.closed.add(siteId);
			return coordinator.runWithRestorePermit(...args);
		},
	);
	const runtimeEnv = {
		PLATFORM_DB: (env as unknown as { PLATFORM_DB: D1Database }).PLATFORM_DB,
		DB_DO: {
			idFromName: (name: string) => name,
			get: () => ({ runWithRestorePermit: borrow }),
		},
		MARKETING_DOMAINS: "marketing.example",
		MARKETING_SITE_SLUG: identity.slug,
	};
	const tasks: Promise<unknown>[] = [];
	const request = async () => {
		const response = await worker.fetch(
			new Request("https://marketing.example/api/contact", { method: "POST" }),
			runtimeEnv as never,
			{
				waitUntil: (task: Promise<unknown>) => tasks.push(task),
			} as unknown as ExecutionContext,
		);
		await response.text();
		await Promise.all(tasks);
		return response;
	};
	const nestedEntries = () =>
		vi
			.mocked(enterCmsRestorePermit)
			.mock.calls.filter(
				([, permit]) => permit.siteId === siteId && permit.kind === "nested",
			);
	return { borrow, request, nestedEntries };
}

describe("contact POST restore permits", () => {
	test("dispatches once per request while sharing one nested reservation", async () => {
		const { request, borrow, nestedEntries } = await fixture();
		expect((await request()).status).toBe(202);
		expect((await request()).status).toBe(202);
		expect(mocks.contact).toHaveBeenCalledTimes(2);
		expect(borrow).toHaveBeenCalledTimes(2);
		expect(nestedEntries()).toHaveLength(1);
	});

	test("a site closed after outer admission blocks dispatch with an uncacheable 503", async () => {
		const { request, nestedEntries } = await fixture(true);
		const response = await request();
		expect(response.status).toBe(503);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(mocks.contact).not.toHaveBeenCalled();
		expect(nestedEntries()).toHaveLength(1);
	});
});
