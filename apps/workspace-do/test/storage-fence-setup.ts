import { env, reset } from "cloudflare:test";
import { beforeEach } from "vite-plus/test";
import {
	organizationStorageDeletions,
	organizationStorageWrites,
} from "@tedix/db/schema/deletion-inventory";
import { tableDdl } from "@tedix/db/test/schema-ddl";

beforeEach(async () => {
	// Worker Vitest isolates each file; scenarios in a file reuse fixture IDs.
	await reset();
	const statements = [
		organizationStorageDeletions,
		organizationStorageWrites,
	].flatMap((table) => tableDdl(table));
	await env.DB.batch(
		statements.map((statement) =>
			env.DB.prepare(
				statement
					.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")
					.replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS "),
			),
		),
	);
});
