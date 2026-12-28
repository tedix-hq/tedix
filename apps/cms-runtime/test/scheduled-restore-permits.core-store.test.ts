/**
 * The shared-core half of src/scheduled-restore-permits.test.ts, run against
 * migrated Postgres. The Workerd suite keeps the Worker Loader envelope and
 * the scheduled tick wiring.
 */
import type { DbQueryClient } from "@tedix/db/query-client";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import { organizations } from "../../../packages/db/src/schema-pg/tables/access";
import { cmsSites } from "../../../packages/db/src/schema-pg/tables/cms";
import { sweepCmsRestorePermitLeases } from "../src/cms-restore-permit-leases";
import type { WithCmsQueryDb } from "../src/core-store";
import { PublicRestorePermits } from "../src/public-restore-permits";
import { runScheduledFanout } from "../src/scheduled-fanout";
import {
	runScheduledTenantWithPermit as runScheduledTenant,
	withScheduledCmsRestorePermit as withScheduledPermit,
} from "../src/scheduled-restore-permits";

let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;
let db: DbQueryClient;
const withDb: WithCmsQueryDb = (run) => run(db);
const leaseContext = {
	withDb,
	waitUntil(_task: Promise<unknown>) {},
	abort: vi.fn(),
};

beforeAll(async () => {
	fixture = await createMigratedPostgres();
	db = fixture.db as unknown as DbQueryClient;
	await fixture.db
		.insert(organizations)
		.values({ id: "org", slug: "scheduled", name: "Scheduled" });
}, 30_000);
afterAll(async () => {
	await fixture?.close();
});

async function site() {
	const siteId = crypto.randomUUID();
	const identity = { siteId, slug: `site-${siteId}`, restoreEpoch: 0 };
	await fixture.db.insert(cmsSites).values({
		id: siteId,
		organizationId: "org",
		slug: identity.slug,
		name: "Tenant",
		canonicalUrl: `https://${identity.slug}.example.test`,
	});
	return identity;
}

async function countPermits(siteId: string) {
	const { rows } = await fixture.engine.query<{ id: string }>(
		"SELECT id FROM cms_restore_permits WHERE site_id = $1",
		[siteId],
	);
	return rows.length;
}

function receiptStorage(
	put: (name: string, value: string) => Promise<unknown> = async () => null,
) {
	return { put, delete: async () => {} } as unknown as R2Bucket;
}

test("reclaims a lost idle cleanup through the next automatic lease sweep", async () => {
	const identity = await site();
	const pool = new PublicRestorePermits(undefined, {
		now: () => Date.now(),
		schedule: () => new Promise<void>(() => {}),
	});
	const request = pool.forRequest(withDb, () => {}, false, leaseContext.abort);
	const permit = {
		...identity,
		permitId: crypto.randomUUID(),
		kind: "outer" as const,
	};
	expect(await request.enter(db, permit)).toBe(true);
	await request.leave(db, permit);
	expect(await countPermits(identity.siteId)).toBe(1);
	await fixture.engine.query(
		"UPDATE cms_restore_permits SET entered_at = '2000-01-01' WHERE site_id = $1",
		[identity.siteId],
	);
	await sweepCmsRestorePermitLeases(db, true);
	expect(await countPermits(identity.siteId)).toBe(0);
});

describe("scheduled restore permit ownership", () => {
	test("does not abort the worker when a completion receipt response is lost", async () => {
		const identity = await site();
		const abort = vi.fn();
		await expect(
			withScheduledPermit(
				db,
				receiptStorage(async () => {
					throw new Error("completion response lost");
				}),
				identity,
				async () => "done",
				undefined,
				{ ...leaseContext, abort },
			),
		).rejects.toThrow("completion response lost");
		expect(abort).not.toHaveBeenCalled();
	});

	test("holds fanout slots until completion receipts are written", async () => {
		const sites = await Promise.all(Array.from({ length: 5 }, site));
		const releaseReceipts = Promise.withResolvers<void>();
		const allReceiptsStarted = Promise.withResolvers<void>();
		let receiptCount = 0;
		const blockedStorage = receiptStorage(async () => {
			if (++receiptCount === 4) allReceiptsStarted.resolve();
			await releaseReceipts.promise;
			return null;
		});
		const tailReady = vi.fn(async () => {});
		const errors = vi.fn();
		const fanout = runScheduledFanout(
			sites,
			async (identity, attempted) => {
				const result = await runScheduledTenant(
					db,
					blockedStorage,
					identity,
					{
						ready: identity === sites[4] ? tailReady : async () => {},
						scheduled: async () => attempted(),
					},
					leaseContext,
				);
				return result.admitted ? "succeeded" : "skipped";
			},
			errors,
		);
		try {
			await Promise.race([allReceiptsStarted.promise, fanout]);
			expect(tailReady).not.toHaveBeenCalled();
		} finally {
			releaseReceipts.resolve();
			await fanout;
		}
		expect(tailReady).toHaveBeenCalled();
		expect(errors).not.toHaveBeenCalled();
		for (const { siteId } of sites) expect(await countPermits(siteId)).toBe(0);
	});
});
