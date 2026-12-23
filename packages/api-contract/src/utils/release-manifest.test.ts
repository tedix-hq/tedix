import { expect, it } from "vite-plus/test";
import { releaseManifest } from "./release-manifest";

const valid = {
	repository: "fictional/product",
	commitSha: "a".repeat(40),
	surface: "api" as const,
	deploymentRunId: "12345",
};

it("refuses a release manifest with missing or malformed metadata", () => {
	for (const repository of [
		undefined,
		"configured-via-private-overlay",
		"fictional/product/extra",
		"https://example.test/repo",
	])
		expect(releaseManifest({ ...valid, repository })).toBeNull();
	for (const commitSha of [undefined, "a".repeat(39), "A".repeat(40)])
		expect(releaseManifest({ ...valid, commitSha })).toBeNull();
	for (const deploymentRunId of [
		undefined,
		"0",
		"-1",
		"1.5",
		"01",
		"1e3",
		"9007199254740992",
		"123abc",
	])
		expect(releaseManifest({ ...valid, deploymentRunId })).toBeNull();
});
