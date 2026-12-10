import { describe, expect, it } from "vite-plus/test";
import { workspaceFileTextKey } from "./workspace-file-text";

describe("workspaceFileTextKey", () => {
	it("keeps each workspace's file texts under its own organization and workspace", () => {
		expect(workspaceFileTextKey("org/a", "w1", "r1")).toBe(
			"workspace-file-text/v1/org%2Fa/w1/r1.json",
		);
	});
});
