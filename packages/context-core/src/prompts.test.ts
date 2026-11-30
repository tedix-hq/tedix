import { describe, expect, it } from "vite-plus/test";
import { OBSERVER_SYSTEM_PROMPT } from "./prompts.js";

describe("OBSERVER_SYSTEM_PROMPT ownerHint='self' guidance", () => {
	it("documents the self sentinel as a genuine first-person commitment", () => {
		expect(OBSERVER_SYSTEM_PROMPT).toContain('ownerHint="self"');
		expect(OBSERVER_SYSTEM_PROMPT.toLowerCase()).toContain(
			"first-person commitment",
		);
	});

	it("explicitly forbids self-owning procedural / tool-invocation self-talk", () => {
		const prompt = OBSERVER_SYSTEM_PROMPT.toLowerCase();
		expect(prompt).toContain('do not set ownerhint="self"');
		// The procedural verb families the parser also rejects.
		for (const verb of ["procedural", "monitoring", "inspection", "routing"]) {
			expect(prompt).toContain(verb);
		}
	});
});

describe("OBSERVER_SYSTEM_PROMPT canonical execution evidence", () => {
	it("treats execution receipts as authoritative without inferring result content", () => {
		expect(OBSERVER_SYSTEM_PROMPT).toContain("Canonical execution evidence");
		expect(OBSERVER_SYSTEM_PROMPT).toContain("Never contradict those records");
		expect(OBSERVER_SYSTEM_PROMPT).toContain(
			"does not reveal or prove the result's contents",
		);
		expect(OBSERVER_SYSTEM_PROMPT).toContain("do not infer that no tools ran");
	});
});
