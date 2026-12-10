import { describe, expect, it } from "vite-plus/test";
import { resolveCorsOrigin } from "./cors";

describe("resolveCorsOrigin", () => {
	it("does not match apexes or deceptive suffixes", () => {
		const policy = { httpsSubdomainSuffixes: ["tedix.dev"] };
		expect(resolveCorsOrigin("https://tedix.dev", policy)).toBeNull();
		expect(resolveCorsOrigin("https://evil-tedix.dev", policy)).toBeNull();
	});
});
