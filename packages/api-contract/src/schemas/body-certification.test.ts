import { describe, expect, it } from "vite-plus/test";
import {
	assertCertifiable,
	DECLARED_BODY_MANIFESTS,
	AGENT_FACET_MANIFEST,
} from "./body-certification";

describe("assertCertifiable", () => {
	it("passes all declared manifests against their current gate state", () => {
		expect(() => assertCertifiable(AGENT_FACET_MANIFEST)).not.toThrow();
		for (const manifest of DECLARED_BODY_MANIFESTS) {
			expect(() => assertCertifiable(manifest)).not.toThrow();
		}
	});
});
