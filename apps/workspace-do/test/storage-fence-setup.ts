import { env } from "cloudflare:test";
import { beforeAll } from "vite-plus/test";
import {
	organizationStorageDeletions,
	organizationStorageWrites,
} from "@tedix/db/schema/deletion-inventory";
import { tableDdl } from "@tedix/db/test/schema-ddl";

beforeAll(async () => {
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
