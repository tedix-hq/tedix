import postgres from "postgres";
import setupTestPostgres from "./postgres-global-setup";
import {
	createIsolatedDatabase,
	migratedTemplate,
	testPostgresUrl,
} from "./test-postgres";

/**
 * One migrated core database for a workerd suite, provided to its Worker
 * bindings as `coreDatabaseUrl`. Fixtures there seed only the rows a case
 * reads, so foreign keys are dropped; triggers, checks and unique indexes
 * stay. `fixture_reset()` empties the tables between cases.
 */
export default async function setupWorkerPostgres(project: {
	provide(key: "coreDatabaseUrl", value: string): void;
}): Promise<() => Promise<void>> {
	const stop = await setupTestPostgres();
	try {
		const database = await createIsolatedDatabase(
			testPostgresUrl(),
			await migratedTemplate(),
		);
		const sql = postgres(database.url, { max: 1, onnotice: () => {} });
		try {
			await sql.unsafe(`
DO $$ DECLARE key record; BEGIN
	FOR key IN SELECT conrelid::regclass AS owner, conname FROM pg_constraint
		WHERE contype = 'f' AND conparentid = 0 AND connamespace = 'public'::regnamespace
	LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', key.owner, key.conname); END LOOP;
END $$;
CREATE FUNCTION fixture_reset() RETURNS void LANGUAGE plpgsql AS $$
DECLARE candidate regclass; filled boolean; targets text[] := '{}'; BEGIN
	FOR candidate IN SELECT oid::regclass FROM pg_class
		WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND NOT relispartition
			-- Migrations seed these two.
			AND relname NOT IN ('auth_context_cache_state', 'ship_lock_state')
	LOOP
		EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s)', candidate) INTO filled;
		IF filled THEN targets := targets || candidate::text; END IF;
	END LOOP;
	IF cardinality(targets) > 0 THEN EXECUTE 'TRUNCATE ' || array_to_string(targets, ', ') || ' RESTART IDENTITY'; END IF;
END $$;`);
		} finally {
			await sql.end();
		}
		project.provide("coreDatabaseUrl", database.url);
		return async () => {
			await database.drop();
			await stop();
		};
	} catch (error) {
		await stop();
		throw error;
	}
}
