import { env } from "cloudflare:workers";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { afterAll, beforeAll } from "vite-plus/test";

/**
 * Storage writes check the deletion ledger through the Worker env. This setup
 * gives every file in the postgres project one migrated, empty ledger, apart
 * from any database its own fixtures create.
 */
let ledger: Awaited<ReturnType<typeof createMigratedPostgres>> | undefined;
beforeAll(async () => {
	ledger = await createMigratedPostgres();
	Object.assign(env, {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: ledger.url,
	});
}, 120_000);
afterAll(() => ledger?.close());
