import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	releaseTediRuntimeLease,
	tryAcquireTediRuntimeLease,
} from "./tedi-runtime-leases";

it("acquires, takes over, and releases Postgres leases and propagates foreign key errors", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example');
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('test-tedi', 'org', 'Test', 'test');
	`);
	const lease = { tediId: "test-tedi", name: "startup", ttlMs: 100 };
	const acquire = (owner: string, nowMs: number) =>
		tryAcquireTediRuntimeLease(db, { ...lease, owner, nowMs });

	expect(await acquire("first", 1_000)).toBe(true);
	expect(await acquire("second", 1_099)).toBe(false);
	expect(await acquire("second", 1_100)).toBe(true);
	expect(await acquire("third", 1_100)).toBe(false);

	await releaseTediRuntimeLease(db, { ...lease, owner: "first" });
	expect(await acquire("third", 1_100)).toBe(false);
	await releaseTediRuntimeLease(db, { ...lease, owner: "second" });
	expect(await acquire("third", 1_100)).toBe(true);

	await expect(
		tryAcquireTediRuntimeLease(db, {
			...lease,
			tediId: "missing-tedi",
			owner: "first",
			nowMs: 1_000,
		}),
	).rejects.toThrow();
});
