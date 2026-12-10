import { describe, expect, it } from "vite-plus/test";
import { isUnsafePathSegment, setByPath } from "./adapter-bindings";

describe("setByPath", () => {
	it("refuses config keys that would reach Object.prototype", () => {
		for (const key of [
			"__proto__.polluted",
			"constructor.prototype.polluted",
			"auth.__proto__",
		]) {
			expect(() => setByPath({}, key, "x")).toThrow("Unsafe config key path");
		}
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(isUnsafePathSegment("token")).toBe(false);
	});
});
