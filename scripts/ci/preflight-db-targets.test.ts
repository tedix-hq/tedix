import { expect, test } from "bun:test";
import { join } from "node:path";
import {
	fsRepoReader,
	isD1SchemaGateInput,
	schemaRuntimeImports,
} from "./preflight-db-targets.mjs";

test("schema, migrations, checker scripts and config run the gate", () => {
	for (const file of [
		"packages/db/src/schema/relations/mcp.ts",
		"packages/db/drizzle/20260101000000_add_column/migration.sql",
		"packages/db/scripts/generate-migration.ts",
		"packages/db/drizzle-pg.config.ts",
	]) {
		expect(isD1SchemaGateInput(file)).toBe(true);
	}
});

test("direct and transitive schema runtime imports run the gate", () => {
	const live = schemaRuntimeImports(
		fsRepoReader(join(import.meta.dirname, "..", "..")),
	);
	const imports = () => live;

	for (const file of [
		"packages/api-contract/src/schemas/tools.ts",
		// The schema reaches common.ts at runtime through tools.ts.
		"packages/api-contract/src/schemas/common.ts",
	]) {
		expect(isD1SchemaGateInput(file, imports)).toBe(true);
	}
});
