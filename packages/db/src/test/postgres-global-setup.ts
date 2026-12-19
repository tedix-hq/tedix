import { randomBytes } from "node:crypto";
import { startLocalPostgres } from "./local-postgres";
import { migratedTemplate } from "./test-postgres";

/**
 * One disposable Postgres server per test run, unless TEST_POSTGRES_URL names
 * one already. Every fixture copies the migrated template into a database of
 * its own; the server and all its data are removed when the run ends.
 */
export default async function setupTestPostgres(): Promise<() => void> {
	const server = process.env.TEST_POSTGRES_URL
		? null
		: await startLocalPostgres({
				container: `tedix-test-pg-${process.pid}-${randomBytes(3).toString("hex")}`,
				settings: [
					"max_connections=400",
					"fsync=off",
					"synchronous_commit=off",
					"full_page_writes=off",
				],
			});
	if (server) process.env.TEST_POSTGRES_URL = server.url;
	const stop = () => {
		if (!server) return;
		delete process.env.TEST_POSTGRES_URL;
		server.stop({ remove: true });
	};
	try {
		await migratedTemplate();
		return stop;
	} catch (error) {
		stop();
		throw error;
	}
}
