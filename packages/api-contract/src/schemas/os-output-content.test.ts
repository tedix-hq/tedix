import { describe, expect, it } from "vite-plus/test";
import { OsOutputFolderPathSchema } from "./os-output-content";

describe("OsOutputFolderPathSchema", () => {
	it("accepts nested folder names with spaces inside a segment", () => {
		const path = "Reports/2026 Q1";
		expect(OsOutputFolderPathSchema.parse(path)).toBe(path);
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
	])("rejects invalid folder path %j", (path) => {
		expect(OsOutputFolderPathSchema.safeParse(path).success).toBe(false);
	});
});
