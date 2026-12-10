import { afterEach, describe, expect, it } from "vite-plus/test";
import { setByPath } from "./path-utils";

afterEach(() => {
	delete (Object.prototype as Record<string, unknown>).polluted;
	delete (Array.prototype as unknown as Record<string, unknown>)[1];
	delete (Object.prototype as Record<string, unknown>).inherited;
});

describe("path-utils prototype safety", () => {
	it("refuses setByPath paths that reach a prototype", () => {
		for (const path of [
			"__proto__.polluted",
			"constructor.prototype.polluted",
			"a.__proto__.polluted",
		]) {
			setByPath({ a: {} }, path, "yes");
		}
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});
