import { describe, expect, it } from "vite-plus/test";
import { validateDelegationOutput } from "./output-schema-validate";

describe("validateDelegationOutput", () => {
	// Output schemas are only checked as a record at the API boundary, so a
	// malformed nested schema must fail validation instead of crashing the relay.
	it("rejects malformed schemas without throwing", () => {
		expect(
			validateDelegationOutput('{"a":1}', { properties: { a: null } }),
		).toEqual({ valid: false, errors: ["root.a: invalid schema"] });
		expect(
			validateDelegationOutput('{"a":1}', {
				enum: "x",
				required: "ab",
			} as never),
		).toEqual({ valid: true, errors: [] });
	});
});
