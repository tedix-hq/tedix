/** Holds one migrated Postgres core database open until stdin closes. */
import setupTestPostgres from "../../../packages/db/src/test/postgres-global-setup";
import { createMigratedPostgres } from "../../../packages/db/src/test/test-postgres";

const stop = await setupTestPostgres();
try {
	const core = await createMigratedPostgres();
	console.log(core.url);
	for await (const _ of process.stdin);
	await core.close();
} finally {
	stop();
}
