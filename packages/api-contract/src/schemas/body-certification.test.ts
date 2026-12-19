import { describe, expect, it } from "vite-plus/test";
import { assertCertifiable } from "./body-certification";
import {
	AGENT_FACET_MANIFEST,
	DECLARED_BODY_MANIFESTS,
} from "./body-manifests";

describe("assertCertifiable", () => {
	it("passes all declared manifests against their current gate state", () => {
		expect(() => assertCertifiable(AGENT_FACET_MANIFEST)).not.toThrow();
		for (const manifest of DECLARED_BODY_MANIFESTS) {
			expect(() => assertCertifiable(manifest)).not.toThrow();
		}
	});
});
