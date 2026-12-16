import { describe, expect, it } from "vite-plus/test";
import { OsOutputFolderPathSchema } from "./os-output-content";

describe("OsOutputFolderPathSchema", () => {
	it("accepts nested folder names with spaces inside a segment", () => {
		expect(OsOutputFolderPathSchema.parse("Reports/2026 Q1")).toBe(
			"Reports/2026 Q1",
		);
	});

	it.each([
		"",
		"/a",
		"a/",
		"a//b",
		"a/ /b",
		"a/./b",
		"a/../b",
		"a /b",
		" a/b",
		"a/b ",
		"a/\u0007b",
		"a/b\n",
	])("rejects invalid folder path %j", (path) => {
		expect(OsOutputFolderPathSchema.safeParse(path).success).toBe(false);
	});
});
