import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { afterAll, beforeAll } from "vite-plus/test";
import { env as workerEnv } from "./stubs/cloudflare-workers";

/**
 * Storage writes check the deletion ledger through the Worker env. Call at file
 * scope to give the whole file one migrated, empty ledger.
 */
export function useDeletionLedger() {
	let ledger: Awaited<ReturnType<typeof createMigratedPostgres>> | undefined;
	beforeAll(async () => {
		ledger = await createMigratedPostgres();
		Object.assign(workerEnv, {
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: ledger.url,
		});
	}, 120_000);
	afterAll(async () => {
		delete (workerEnv as Record<string, unknown>).CORE_STORE;
		delete (workerEnv as Record<string, unknown>).CORE_DATABASE_URL;
		await ledger?.close();
	});
}
