import type { DbClient } from "@tedix/db/client";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import {
	createIsolatedDatabase,
	createMigratedPostgres,
	migratedTemplate,
	type PostgresTestEngine,
	testPostgresUrl,
} from "@tedix/db/test/test-postgres";
import { onTestFinished } from "vite-plus/test";

/** An isolated migrated database for routes that open their own core scope. */
export async function migratedCoreDatabase() {
	const url = testPostgresUrl();
	const database = await createIsolatedDatabase(
		url,
		await migratedTemplate(url),
	);
	onTestFinished(database.drop);
	return database;
}

/** A migrated query client for services that take the core database directly. */
export async function migratedCoreFixture(
	...args: Parameters<typeof createMigratedPostgres>
) {
	const fixture = await createMigratedPostgres(...args);
	onTestFinished(fixture.close);
	return fixture;
}

/**
 * Insert fixture rows without their parents or writer guards, for cases that
 * need rows the schema refuses (another tenant's row on this tenant's Work, a
 * child whose parent is irrelevant). Checks are back on when it returns, so
 * the code under test still meets every constraint and trigger.
 */
export async function seedUnchecked(engine: PostgresTestEngine, sql: string) {
	await engine.exec("SET session_replication_role = replica");
	try {
		await engine.exec(sql);
	} finally {
		await engine.exec("SET session_replication_role = origin");
	}
}

export async function seedCoreOrganizations(db: DbClient, ...ids: string[]) {
	await db
		.insert(organizations)
		.values(ids.map((id) => ({ id, name: id, slug: id })));
}

export async function seedCoreTedi(
	db: DbClient,
	organizationId: string,
	id: string,
) {
	await db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id,
		organizationId,
		name: id,
		slug: id,
	});
}
