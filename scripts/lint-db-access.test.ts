import { expect, test } from "bun:test";
import { analyzeSqliteIndexHints } from "./lint-db-access";

test("an inline unary-plus sql hint fails outside the dialect helper", () => {
	const files = [
		{
			path: "packages/db/src/queries/example.ts",
			text: "const a = sql`+${t.orgId} = ${id}`;\nconst b = sql<number>` +${t.x}`;",
		},
		{
			path: "packages/db/src/core-store/dialect.ts",
			text: "return sql`+${column}`;",
		},
		{
			path: "packages/cli/src/format.ts",
			text: "// sql`+${x}`\nconst line = `+${n} more`;\nconst v = sql`${sqliteIndexHint(db, t.orgId)} = ${id}`;",
		},
	];
	const failures = analyzeSqliteIndexHints(files);
	expect(failures).toHaveLength(2);
	expect(failures[0]).toContain("example.ts:1");
	expect(failures[1]).toContain("example.ts:2");
});
