import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	fsRepoReader,
	isD1SchemaGateInput,
	schemaRuntimeImports,
} from "./preflight-db-targets.mjs";

describe("isD1SchemaGateInput", () => {
	test("schema, migrations, checker scripts and config run the gate", () => {
		for (const file of [
			"packages/db/src/schema/tools.ts",
			"packages/db/src/schema/relations/mcp.ts",
			"packages/db/drizzle/0420_add_column.sql",
			"packages/db/drizzle/meta/_journal.json",
			"packages/db/scripts/check-migrations.ts",
			"packages/db/drizzle.config.ts",
			"packages/db/migration-integrity.json",
			"packages/db/wrangler.jsonc",
			"packages/db/package.json",
		]) {
			expect(isD1SchemaGateInput(file)).toBe(true);
		}
	});
});

/*
 * Against the live import graph, so these fail if a real schema module stops
 * being reached, or the walk starts sweeping in all of api-contract.
 */
describe("isD1SchemaGateInput with the schema's runtime imports", () => {
	const live = schemaRuntimeImports(
		fsRepoReader(join(import.meta.dirname, "..", "..")),
	);
	const imports = () => live;

	test("an api-contract file the schema imports runs the gate", () => {
		for (const file of [
			"packages/api-contract/src/schemas/tools.ts",
			"packages/api-contract/src/schemas/common.ts",
			"packages/api-contract/src/constants/enums.ts",
		]) {
			expect(isD1SchemaGateInput(file, imports)).toBe(true);
		}
	});
});
