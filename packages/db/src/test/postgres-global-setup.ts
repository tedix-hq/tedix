import { startTestPostgres, TEST_OWNER_ENV } from "./shared-test-postgres";
import { migratedTemplate } from "./test-postgres";

/**
 * Points this test run at the computer's shared throwaway Postgres server,
 * unless TEST_POSTGRES_URL names one already. Every fixture copies the migrated
 * template into a database of its own. A run that ends, or is killed, lets go
 * of the server; see `shared-test-postgres.ts`.
 */
export default async function setupTestPostgres(): Promise<
	() => Promise<void>
> {
	const server = process.env.TEST_POSTGRES_URL
		? null
		: await startTestPostgres();
	if (server) {
		process.env.TEST_POSTGRES_URL = server.url;
		process.env[TEST_OWNER_ENV] = String(server.owner);
	}
	const stop = async () => {
		if (!server) return;
		delete process.env.TEST_POSTGRES_URL;
		delete process.env[TEST_OWNER_ENV];
		await server.stop();
	};
	try {
		await migratedTemplate();
		return stop;
	} catch (error) {
		await stop();
		throw error;
	}
}
