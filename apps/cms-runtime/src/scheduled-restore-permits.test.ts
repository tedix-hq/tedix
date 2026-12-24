import { env } from "cloudflare:workers";
import {
	createExecutionContext,
	waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { DbQueryClient } from "@tedix/db/query-client";

// Shared-core permit SQL runs on Postgres in
// test/scheduled-restore-permits.core-store.test.ts.
const permits = vi.hoisted(() => ({
	held: new Set<string>(),
	retentionSweeps: vi.fn(async () => 0),
}));
vi.mock(
	"@tedix/db/queries/cms-restore-fences/permits",
	async (importOriginal) => {
		const release = async (
			_db: unknown,
			permit: { permitId: string },
		): Promise<boolean> => permits.held.delete(permit.permitId);
		return {
			...(await importOriginal<
				typeof import("@tedix/db/queries/cms-restore-fences/permits")
			>()),
			enterCmsRestorePermit: async (
				_db: unknown,
				permit: { permitId: string },
			) => {
				permits.held.add(permit.permitId);
				return true;
			},
			leaveCmsRestorePermit: release,
			leaveCompletedCmsScheduledPermit: release,
			deleteExpiredCmsBundleRetentionPermits: permits.retentionSweeps,
		};
	},
);
vi.mock("./cms-restore-permit-leases", () => ({
	sweepCmsRestorePermitLeases: async () => 0,
}));

import { runScheduledTenantWithPermit as runScheduledTenant } from "./scheduled-restore-permits";
import cmsRuntime from "./index";
import { tenantRuntimeEntrypointModule } from "./tenant-bundles";

const bindings = env as unknown as {
	RECOVERY_STORAGE: R2Bucket;
	LOADER: WorkerLoader;
};
const db = {} as DbQueryClient;
const storage = bindings.RECOVERY_STORAGE;
const identity = { siteId: "site", slug: "site", restoreEpoch: 0 };
const leaseContext = {
	withDb: <T>(run: (db: DbQueryClient) => Promise<T>) => run(db),
	waitUntil(_task: Promise<unknown>) {},
	abort: vi.fn(),
};

beforeEach(() => {
	permits.held.clear();
	permits.retentionSweeps.mockClear();
});

test("sweeps expired bundle retention permits on the hourly production tick", async () => {
	for (const minute of [5, 10]) {
		const ctx = createExecutionContext();
		await cmsRuntime.scheduled(
			{
				cron: "*/5 * * * *",
				scheduledTime: Date.UTC(2026, 11, 3, 12, minute),
			} as ScheduledController,
			// No fanout credentials: the tick stops after its sweeps.
			env as Parameters<typeof cmsRuntime.scheduled>[1],
			ctx,
		);
		await waitOnExecutionContext(ctx);
		expect(permits.retentionSweeps).toHaveBeenCalledTimes(
			minute === 10 ? 1 : 0,
		);
	}
	expect(permits.retentionSweeps).toHaveBeenCalledWith(expect.anything(), {
		limit: 1_000,
	});
});

function tenant(source: string) {
	const worker = bindings.LOADER.get(
		`scheduled-permit-tenant:${crypto.randomUUID()}`,
		() => ({
			compatibilityDate: "2026-05-14",
			mainModule: "entry.mjs",
			modules: {
				"entry.mjs": tenantRuntimeEntrypointModule("./handler.mjs"),
				"handler.mjs": { js: source },
			},
		}),
	);
	const entrypoint = worker.getEntrypoint() as unknown as {
		ready(): Promise<true>;
		scheduled(
			controller: ScheduledController,
			completed: () => Promise<void>,
		): Promise<{ ok: true } | { ok: false; error: string }>;
	};
	return {
		ready: () => entrypoint.ready(),
		scheduled: (completed: () => Promise<void>) =>
			entrypoint.scheduled(
				{
					cron: "* * * * *",
					scheduledTime: Date.now(),
				} as ScheduledController,
				completed,
			),
	};
}

describe("scheduled tenant runs", () => {
	test("a bundle that fails to start holds no permit", async () => {
		const enter = vi.spyOn(permits.held, "add");
		await expect(
			runScheduledTenant(
				db,
				storage,
				identity,
				tenant(`throw new Error("bundle broken"); export default {};`),
				leaseContext,
			),
		).rejects.toThrow();
		expect(enter).not.toHaveBeenCalled();
		expect(permits.held.size).toBe(0);
	});

	test("a throwing handler settles through the envelope and releases its permit", async () => {
		await expect(
			runScheduledTenant(
				db,
				storage,
				identity,
				tenant(`export default {
  scheduled() { throw new Error("handler failed"); },
};`),
				leaseContext,
			),
		).resolves.toEqual({
			admitted: true,
			value: { ok: false, error: "Error: handler failed" },
		});
		expect(leaseContext.abort).not.toHaveBeenCalled();
		expect(permits.held.size).toBe(0);
	});
});
