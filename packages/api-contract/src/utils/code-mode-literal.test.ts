import { describe, expect, it } from "vite-plus/test";
import { codeModeLiteral } from "./code-mode-literal";

const evaluate = (literal: string) => new Function(`return ${literal}`)();

describe("codeModeLiteral", () => {
	it("round-trips nested objects and hostile strings through evaluation", () => {
		const value = {
			nested: { list: [1, "two", { three: null }], empty: {} },
			script: "</script><script>alert(1)</script>",
			separators: "a\u2028b\u2029c",
			quotes: `"double" 'single' \`back\``,
			backslashes: "C:\\path\\to\\file \\u2028 literal",
			unicode: "héllo 😀 \0 \t\n\r",
			template: "${process.exit(1)}",
		};
		const literal = codeModeLiteral(value);
		expect(literal).not.toContain("\u2028");
		expect(literal).not.toContain("\u2029");
		expect(literal).not.toContain("</");
		expect(evaluate(literal)).toEqual(value);
	});
});
