import { describe, expect, it } from "bun:test";
import { findBypasses } from "./lint-do-jurisdiction.ts";

describe("findBypasses", () => {
	it("flags every namespace addressing method", () => {
		const source = [
			"env.A.idFromName(name);",
			"env.B.idFromString(id);",
			"env.C.newUniqueId();",
			"env.D.getByName(name);",
			"env.E.jurisdiction('eu');",
		].join("\n");
		expect(findBypasses(source).map((f) => f.method)).toEqual([
			"idFromName",
			"idFromString",
			"newUniqueId",
			"getByName",
			"jurisdiction",
		]);
	});
});
