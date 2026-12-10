import { expect, it } from "vite-plus/test";
import { readOsBuildSha } from "./os-version-plugin";

it("uses the supplied full SHA and rejects placeholders", () => {
	expect(readOsBuildSha({ GIT_SHA: "a".repeat(40) })).toBe("a".repeat(40));
	expect(() => readOsBuildSha({ GIT_SHA: "unknown" })).toThrow("full Git SHA");
	expect(() => readOsBuildSha({ TEDIX_BUILD_SHA: "short" })).toThrow(
		"full Git SHA",
	);
});
