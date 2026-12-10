import { expect, test } from "bun:test";
import { specOutcome } from "../../apps/os/browser-tests/spec-outcome";

test("a clean fixture exit still invalidates a failed or successful spec", () => {
	expect(specOutcome(1, 0)).toBe("FAIL (fixture server exited 0; spec exit 1)");
	expect(specOutcome(0, 0)).toBe("FAIL (fixture server exited 0; spec exit 0)");
});
