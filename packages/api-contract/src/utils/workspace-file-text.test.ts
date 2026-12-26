import { describe, expect, it } from "vite-plus/test";
import { officeFileText, workspaceFileTextKey } from "./workspace-file-text";

describe("workspaceFileTextKey", () => {
	it("keeps each workspace's file texts under its own organization and workspace", () => {
		expect(workspaceFileTextKey("org/a", "w1", "r1")).toBe(
			"workspace-file-text/v1/org%2Fa/w1/r1.json",
		);
	});
});

describe("officeFileText", () => {
	it("puts a cell on one line without stalling on a long run of spaces", () => {
		const read = (cell: string) =>
			officeFileText({
				kind: "sheet",
				format: "csv",
				truncated: false,
				sheets: [{ name: "Sheet1", rows: [[cell]] }],
			});
		expect(read("a \n\n b|c")).toContain("| 1 | a b\\|c |");
		const started = performance.now();
		read(`${"\t".repeat(100_000)}x`);
		// Rescanning the run took about five seconds.
		expect(performance.now() - started).toBeLessThan(1_000);
	});
});
