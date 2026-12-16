import { describe, expect, it } from "vite-plus/test";
import { isUniqueConstraintError } from "./unique-constraint";

describe("isUniqueConstraintError", () => {
	it("recognises a Postgres 23505 wrapped in a DrizzleQueryError cause", () => {
		const driver = Object.assign(new Error("boom"), { code: "23505" });
		const wrapped = new Error("insert ...", { cause: driver });
		expect(isUniqueConstraintError(wrapped)).toBe(true);
		expect(isUniqueConstraintError(new Error("insert ..."))).toBe(false);
	});

	it("recognises D1 text on the error or its cause", () => {
		const driver = new Error("UNIQUE constraint failed: skill_entries.slug");
		expect(isUniqueConstraintError(driver)).toBe(true);
		expect(isUniqueConstraintError(new Error("sql", { cause: driver }))).toBe(
			true,
		);
	});

	it("ignores other constraint failures", () => {
		expect(
			isUniqueConstraintError(new Error("NOT NULL constraint failed: a.b")),
		).toBe(false);
	});
});
