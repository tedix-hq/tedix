import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { readDuplicateIndexes } from "./duplicate-index-report";

it("names only indexes that another index fully covers", async () => {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	await pg.engine.exec(`
		CREATE TABLE twins (a text NOT NULL, b text, c int);
		CREATE UNIQUE INDEX twins_unique ON twins (a, b);
		CREATE INDEX twins_same ON twins (a, b);
		CREATE UNIQUE INDEX twins_unique_again ON twins (a, b);
		CREATE INDEX twins_order ON twins (b, a);
		CREATE INDEX twins_desc ON twins (a, b DESC);
		CREATE INDEX twins_partial ON twins (a, b) WHERE c > 0;
		CREATE INDEX twins_opclass ON twins (a text_pattern_ops, b);
		CREATE INDEX twins_include ON twins (a, b) INCLUDE (c);
		CREATE INDEX twins_lower ON twins (lower(a), b);`);
	const rows = await readDuplicateIndexes(pg.db);
	expect(
		rows
			.filter((row) => row.table === "public.twins")
			.map((row) => [row.index, row.keptIndex, row.keptUnique]),
	).toEqual([
		["twins_same", "twins_unique", true],
		["twins_same", "twins_unique_again", true],
	]);
	expect(rows.every((row) => row.server === "primary")).toBe(true);
});
