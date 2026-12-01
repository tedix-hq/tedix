import { describe, expect, it } from "vite-plus/test";
import { matchWorkRules } from "./work-rules";

const jsonb = {
	id: "jsonb",
	match: {
		added: { contains: ["JSON.stringify("], in: ["packages/db/src/**"] },
	},
};
const migration = {
	id: "pg-migration",
	match: { paths: ["packages/db/drizzle-pg/**/migration.sql"] },
};
const bulk = {
	id: "bulk-writes",
	match: { text: ["bulk"], kinds: ["operations"] },
};

describe("matchWorkRules", () => {
	it("applies only rules whose trigger matches what the Work touched", () => {
		const matched = matchWorkRules([jsonb, migration, bulk], {
			kind: "coding",
			text: "Store tool output",
			changes: [
				{ path: "packages/cli/src/a.ts", added: "JSON.stringify(x)" },
				{ path: "./packages/db/drizzle-pg/2026_x/migration.sql" },
			],
			tools: [],
		});
		// Added text outside `in` and a text match on the wrong kind stay silent.
		expect(matched.map(({ rule, reasons }) => [rule.id, reasons])).toEqual([
			["pg-migration", ["changed packages/db/drizzle-pg/2026_x/migration.sql"]],
		]);
	});

	it("matches non-code Work on its text and skips rules that are not active", () => {
		const situation = {
			kind: "operations",
			text: "Bulk re-file the sales follow-ups",
			changes: [],
			tools: [],
		};
		expect(matchWorkRules([bulk], situation)[0]?.reasons).toEqual([
			'the Work mentions "bulk"',
		]);
		expect(matchWorkRules([{ ...bulk, state: "retired" }], situation)).toEqual(
			[],
		);
	});
});
