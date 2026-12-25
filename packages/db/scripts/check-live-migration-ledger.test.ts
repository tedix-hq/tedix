import { describe, expect, it } from "vite-plus/test";
import { compareMigrationLedger } from "./check-live-migration-ledger";

describe("local D1 migration ledger", () => {
	const expected = ["a/migration.sql", "b/migration.sql"];

	it("accepts an exact ledger and an allowed prefix", () => {
		expect(compareMigrationLedger(expected, expected, false)).toEqual({
			appliedCount: 2,
			pending: [],
		});
		expect(compareMigrationLedger(expected, [expected[0]!], true)).toEqual({
			appliedCount: 1,
			pending: [expected[1]],
		});
	});

	it("rejects unknown, reordered, and unallowed pending entries", () => {
		expect(() => compareMigrationLedger(expected, ["unknown"], true)).toThrow(
			"diverged",
		);
		expect(() => compareMigrationLedger(expected, [], false)).toThrow(
			"pending migration",
		);
	});
});
