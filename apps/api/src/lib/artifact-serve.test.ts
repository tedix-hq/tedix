import { describe, expect, it } from "vite-plus/test";
import { resolveBundleObject } from "./artifact-serve";
import { isOwnedArtifactR2Uri } from "./artifact-uri-ownership";

const BUNDLE = {
	uri: "r2://test-tedi-artifacts/tedi-1/artifacts/deliverable/bundle/art-1/",
	metadata: { bundle: true, entrypoint: "index.html" },
};

describe("resolveBundleObject", () => {
	it("rejects traversal — plain and percent-encoded", () => {
		expect(resolveBundleObject(BUNDLE, "../secret")).toBeNull();
		expect(resolveBundleObject(BUNDLE, "%2e%2e/secret")).toBeNull();
		expect(resolveBundleObject(BUNDLE, "a/%2E%2E/b")).toBeNull();
	});

	it("rejects non-prefix uris (single-file artifacts)", () => {
		expect(
			resolveBundleObject(
				{ uri: "r2://bucket/key.html", metadata: { bundle: true } },
				"x",
			),
		).toBeNull();
	});

	it("keeps a resolved bundle object inside the owning artifact namespace", () => {
		const target = resolveBundleObject(BUNDLE, "js/app.js");
		expect(
			isOwnedArtifactR2Uri({
				uri: target?.uri,
				organizationId: "org-1",
				tediId: "tedi-1",
			}),
		).toBe(true);
		expect(
			isOwnedArtifactR2Uri({
				uri: "r2://test-tedi-artifacts/orgs/other-org/tedis/22222222-2222-4222-8222-222222222222/workstations/coding/processes/p/terminal/app.js",
				organizationId: "org-1",
				tediId: "tedi-1",
			}),
		).toBe(false);
	});
});
