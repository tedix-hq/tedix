import { expect, it } from "vite-plus/test";
import { createTestPostgres } from "../test/test-postgres";
import {
	readAppliedPostgresMigrations,
	readMigrationPublicationRevision,
} from "./migration-inspection";

it("advances the publication fence from the Postgres migration ledger", async () => {
	const { db, engine, close } = await createTestPostgres();
	try {
		await engine.exec(`CREATE TABLE core_copy_migrations (
			name text PRIMARY KEY,
			applied_at timestamptz NOT NULL DEFAULT now()
		)`);
		expect(await readMigrationPublicationRevision(db)).toBeNull();
		expect(await readAppliedPostgresMigrations(db)).toEqual([]);

		await engine.exec(`
			INSERT INTO core_copy_migrations(name) VALUES
				('20260102000000_second'), ('20260101000000_first')
		`);
		expect(await readMigrationPublicationRevision(db)).toEqual({
			id: 2,
			name: "20260102000000_second",
		});
		expect((await readAppliedPostgresMigrations(db)).toSorted()).toEqual([
			"20260101000000_first",
			"20260102000000_second",
		]);

		await engine.exec(
			"INSERT INTO core_copy_migrations(name) VALUES ('20260103000000_third')",
		);
		expect(await readMigrationPublicationRevision(db)).toEqual({
			id: 3,
			name: "20260103000000_third",
		});
	} finally {
		await close();
	}
});
