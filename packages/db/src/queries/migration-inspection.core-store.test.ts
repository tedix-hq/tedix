import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	readAppliedPostgresMigrations,
	readMigrationPublicationRevision,
} from "./migration-inspection";

// The publication fence reads the ledger the selected store actually keeps:
// D1's tedix_drizzle_migrations (exercised in
// scripts/check-d1-migration-chain.test.ts) or Postgres's core_copy_migrations,
// which core-copy's applySchema writes for every applied drizzle-pg migration.
describe("readMigrationPublicationRevision on postgres", () => {
	let fixture: Awaited<ReturnType<typeof createPGliteFacade>>;
	beforeAll(async () => {
		fixture = await createPGliteFacade();
		await fixture.engine.exec(`CREATE TABLE core_copy_migrations(
			name text PRIMARY KEY,
			applied_at timestamptz NOT NULL DEFAULT now()
		)`);
	});
	afterAll(() => fixture.close());

	it("returns no revision before the first applied migration", async () => {
		expect(await readMigrationPublicationRevision(fixture.db)).toBeNull();
	});

	it("returns the latest applied migration in apply order", async () => {
		// Inserted out of name order: the fence must follow the ledger's
		// migration order, not insertion order.
		await fixture.engine.exec(`INSERT INTO core_copy_migrations(name) VALUES
			('20260102000000_second'), ('20260101000000_first')`);
		expect(await readMigrationPublicationRevision(fixture.db)).toEqual({
			id: 2,
			name: "20260102000000_second",
		});
		expect((await readAppliedPostgresMigrations(fixture.db)).sort()).toEqual([
			"20260101000000_first",
			"20260102000000_second",
		]);
	});

	it("moves the revision when a newer migration lands", async () => {
		await fixture.engine.exec(
			`INSERT INTO core_copy_migrations(name) VALUES ('20260103000000_third')`,
		);
		// A publication fenced on the previous head now reads a different
		// revision, so a stale expectedMigration is rejected.
		expect(await readMigrationPublicationRevision(fixture.db)).toEqual({
			id: 3,
			name: "20260103000000_third",
		});
	});
});
