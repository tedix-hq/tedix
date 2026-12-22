import { expect, test } from "bun:test";
import { analyzeSqliteIndexHints } from "./lint-db-access";

test("rejects inline SQLite index hints in plain and typed SQL tags", () => {
	expect(
		analyzeSqliteIndexHints([
			{
				path: "packages/db/src/queries/example.ts",
				text: "const filter = sql`+${t.orgId} = ${id}`;\nconst value = sql<number>` +${t.x}`;",
			},
		]),
	).toHaveLength(2);
});

test("ignores an inline SQLite index hint in a comment", () => {
	expect(
		analyzeSqliteIndexHints([
			{
				path: "packages/db/src/queries/example.ts",
				text: "// sql`+${t.orgId} = ${id}`",
			},
		]),
	).toHaveLength(0);
});
