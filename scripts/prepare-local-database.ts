/**
 * Adds the empty database that first starts copy to a packaged Postgres.
 * Usage: bun scripts/prepare-local-database.ts <Postgres installation>
 * The Mac app's packaging runs it; see scripts/lib/native-postgres.ts.
 */
import { prepareLocalCoreData } from "./lib/local-core-postgres";

const installation = process.argv[2];
if (!installation)
	throw new Error("usage: prepare-local-database <Postgres installation>");
await prepareLocalCoreData(installation);
