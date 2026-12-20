import type { DbClient } from "@tedix/db/client";
import { organizations } from "@tedix/db/schema/organizations";
import { tedis } from "@tedix/db/schema/tedis";
import {
	createIsolatedDatabase,
	createMigratedPostgres,
	migratedTemplate,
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
	await db.insert(tedis).values({ id, organizationId, name: id, slug: id });
}
