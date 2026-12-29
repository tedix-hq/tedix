import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	createMigratedPostgres,
	createPostgresSessionStore,
} from "../../test/test-postgres";
import {
	assertOrganizationStorageDrained,
	beginOrganizationStorageDeletion,
	delegateOrganizationStorageFenceChecks,
	isOrganizationStorageDeleted,
	organizationStorageFenceDeadline,
	readOrganizationStorageFence,
	shareOrganizationStorageFenceChecks,
	withOrganizationStorageWrite,
} from "./storage-fence";
import {
	readOrganizationStorageReceipts,
	readWorkspaceDeletionReceipts,
	recordOrganizationStorageReceipt,
	recordWorkspaceDeletionReceipt,
} from "./receipts";
import {
	readDeletionInventorySources,
	recordDeletionInventorySource,
} from "./sources";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const close of cleanups.splice(0)) await close();
});

async function ledgerFixture() {
	const queries: string[] = [];
	const observe = (sql: string) => {
		queries.push(sql);
	};
	const pg = await createMigratedPostgres(observe);
	cleanups.push(pg.close);
	return {
		ledger: pg.db,
		execute: pg.engine.exec,
		// Separate sessions have separate in-memory fence checks.
		newIsolateLedger: async () => {
			const session = await createPostgresSessionStore(pg.url, observe);
			cleanups.unshift(session.close);
			return session.db;
		},
		fenceReads: () =>
			queries.filter((sql) =>
				sql.includes('from "organization_storage_deletions"'),
			).length,
	};
}

describe("deletion ledger", () => {
	it("fences storage writes, holds long writes for the drain check and keeps receipts once", async () => {
		const { ledger } = await ledgerFixture();
		const organizationId = "org-fenced";
		expect(
			await organizationStorageFenceDeadline(ledger, organizationId),
		).toBeGreaterThan(Date.now());
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let finish!: () => void;
		const write = withOrganizationStorageWrite(
			ledger,
			organizationId,
			"r2",
			() => new Promise<void>((resolve) => (finish = resolve)),
		);
		await vi.advanceTimersByTimeAsync(30_000);
		vi.useRealTimers();
		await vi.waitFor(() =>
			expect(
				assertOrganizationStorageDrained(ledger, organizationId),
			).rejects.toThrow("still in flight"),
		);
		finish();
		await write;
		await assertOrganizationStorageDrained(ledger, organizationId);

		const fence = await beginOrganizationStorageDeletion(
			ledger,
			organizationId,
		);
		expect(fence.startedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
		expect(
			await beginOrganizationStorageDeletion(ledger, organizationId),
		).toEqual(fence);
		expect(await isOrganizationStorageDeleted(ledger, organizationId)).toBe(
			true,
		);

		for (let i = 0; i < 2; i++) {
			await recordOrganizationStorageReceipt(
				ledger,
				organizationId,
				"r2",
				"R2_BUCKET:orgs/org-fenced/",
			);
			await recordWorkspaceDeletionReceipt(ledger, {
				organizationId,
				workspaceId: "workspace-one",
				operationId: fence.operationId,
				completedAt: `2026-12-1${i}T00:00:00.000Z`,
			});
		}
		expect(
			(await readOrganizationStorageReceipts(ledger, organizationId)).map(
				({ source, target }) => [source, target],
			),
		).toEqual([["r2", "R2_BUCKET:orgs/org-fenced/"]]);
		expect(await readWorkspaceDeletionReceipts(ledger, organizationId)).toEqual(
			[
				{
					organizationId,
					workspaceId: "workspace-one",
					operationId: fence.operationId,
					completedAt: "2026-12-10T00:00:00.000Z",
				},
			],
		);
	});

	it("replaces a retryable inventory source once and keeps a recorded one", async () => {
		const { ledger } = await ledgerFixture();
		const operation = {
			owner: { kind: "organization", organizationId: "org-one" },
			operationId: "operation-one",
			version: 1,
		} as const;
		const result = (status: "recorded" | "retryable", organizationId: string) =>
			({
				source: "logs-db",
				status,
				targets: [{ kind: "logs-partition", organizationId }],
				unresolved: [],
			}) as unknown as Parameters<typeof recordDeletionInventorySource>[2];
		await recordDeletionInventorySource(
			ledger,
			operation,
			result("retryable", "first"),
		);
		await recordDeletionInventorySource(
			ledger,
			operation,
			result("recorded", "second"),
		);
		await recordDeletionInventorySource(
			ledger,
			operation,
			result("recorded", "third"),
		);
		expect(await readDeletionInventorySources(ledger, operation)).toEqual([
			result("recorded", "second"),
		]);
	});
});

it("refreshes an aging fence check off the request path and re-reads an expired one", async () => {
	const { ledger, fenceReads } = await ledgerFixture();
	vi.setSystemTime(Date.now());
	await organizationStorageFenceDeadline(ledger, "org-one");
	expect(fenceReads()).toBe(1);
	// An aging check still admits while one detached query refreshes it.
	vi.setSystemTime(Date.now() + 4_201_000);
	const aging = readOrganizationStorageFence(ledger, "org-one")!;
	expect(aging).toBeGreaterThan(Date.now());
	expect(readOrganizationStorageFence(ledger, "org-one")).toBe(aging);
	await vi.waitFor(() =>
		expect(readOrganizationStorageFence(ledger, "org-one")).toBeGreaterThan(
			aging,
		),
	);
	expect(fenceReads()).toBe(2);

	vi.setSystemTime(Date.now() + 7_201_000);
	expect(readOrganizationStorageFence(ledger, "org-one")).toBeUndefined();
	await beginOrganizationStorageDeletion(ledger, "org-one");
	expect(await organizationStorageFenceDeadline(ledger, "org-one")).toBe(0);
});

it("lets a new isolate adopt a recent passing fence check without extending it", async () => {
	const { ledger, fenceReads, newIsolateLedger } = await ledgerFixture();
	const entries = new Map<string, string>();
	const kv = {
		get: vi.fn(async (key: string) => entries.get(key) ?? null),
		put: vi.fn(async (key: string, value: string) => {
			entries.set(key, value);
		}),
	};
	const isolate = async () => {
		const client = await newIsolateLedger();
		shareOrganizationStorageFenceChecks(client, kv);
		return client;
	};
	const first = await organizationStorageFenceDeadline(
		await isolate(),
		"org-one",
	);

	vi.setSystemTime(Date.now() + 120_000);
	expect(
		await organizationStorageFenceDeadline(await isolate(), "org-one"),
	).toBe(first);
	expect(fenceReads()).toBe(1);

	// A copy older than the refresh point is ignored, so the purge fence is seen.
	await beginOrganizationStorageDeletion(ledger, "org-one");
	vi.setSystemTime(Date.now() + 3_500_000);
	expect(
		await organizationStorageFenceDeadline(await isolate(), "org-one"),
	).toBe(0);
	expect(kv.put).toHaveBeenCalledTimes(1);
});

it("adopts a delegated fence deadline once per organization and never one past its own reuse window", async () => {
	const { ledger, fenceReads, newIsolateLedger } = await ledgerFixture();
	vi.setSystemTime(Date.now());
	const shared = Date.now() + 3_000_000;
	const source = vi.fn(async (organizationId: string) => {
		if (organizationId === "org-one") return shared;
		if (organizationId === "org-two") return Date.now() + 7_300_000;
		throw new Error("API unavailable");
	});
	const isolate = await newIsolateLedger();
	delegateOrganizationStorageFenceChecks(isolate, source);

	const [first, second] = await Promise.all([
		organizationStorageFenceDeadline(isolate, "org-one"),
		organizationStorageFenceDeadline(isolate, "org-one"),
	]);
	expect([first, second]).toEqual([shared, shared]);
	expect(source).toHaveBeenCalledTimes(1);
	expect(fenceReads()).toBe(0);

	// A deadline beyond the purge grace, or a failed call, uses the primary.
	for (const organization of ["org-two", "org-three"]) {
		await beginOrganizationStorageDeletion(ledger, organization);
		expect(await organizationStorageFenceDeadline(isolate, organization)).toBe(
			0,
		);
	}
});
