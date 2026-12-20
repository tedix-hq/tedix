import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { tediRuntimeLeases } from "../schema/tedi-runtime";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedPostgres } from "../test/test-postgres";
import { schemaDdl } from "../test/schema-ddl";
import {
	releaseTediRuntimeLease,
	tryAcquireTediRuntimeLease,
} from "./tedi-runtime-leases";

const parent =
	"CREATE TABLE tedis (id TEXT PRIMARY KEY NOT NULL); INSERT INTO tedis VALUES ('test-tedi');";

async function leaseFixture(store: "d1" | "postgres") {
	if (store === "postgres") {
		const fixture = await createMigratedPostgres();
		try {
			await fixture.engine.exec(`
				INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example');
				INSERT INTO tedis (id, organization_id, name, slug)
				VALUES ('test-tedi', 'org', 'Test', 'test');
			`);
		} catch (error) {
			await fixture.close();
			throw error;
		}
		return fixture;
	}

	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(parent);
	sqlite.exec(schemaDdl(tediRuntimeLeases));
	return {
		db: createDbClient(createD1Facade(sqlite)),
		close: () => sqlite.close(),
	};
}

it.each(["d1", "postgres"] as const)(
	"acquires, takes over, and releases leases on %s and propagates foreign key errors",
	async (store) => {
		const { db, close } = await leaseFixture(store);
		try {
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
		} finally {
			await close();
		}
	},
);
