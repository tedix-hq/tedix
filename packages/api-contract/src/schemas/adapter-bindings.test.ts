import { describe, expect, it } from "vite-plus/test";
import { setByPath } from "./adapter-bindings";

describe("setByPath", () => {
	it("refuses config keys that would reach Object.prototype", () => {
		for (const key of [
			"__proto__.polluted",
			"constructor.prototype.polluted",
			"auth.__proto__",
		]) {
			expect(() => setByPath({}, key, "x")).toThrow();
		}
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});
