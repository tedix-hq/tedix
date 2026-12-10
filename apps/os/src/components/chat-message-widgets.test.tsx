import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { StructuredReadResult } from "./chat-message-parts";

/**
 * Direct-read results are MCP tool output rendered inside the transcript, in
 * the transcript's own voice. React escapes markup on this path, so what has
 * to be stripped is the INVISIBLE layer: a RIGHT-TO-LEFT OVERRIDE reorders
 * what the operator reads without changing the string, which is exactly the
 * bypass `@/lib/untrusted-text` was written to make impossible to forget.
 */
describe("StructuredReadResult sanitizes tool-authored strings", () => {
	const RLO = "‮";
	const LRI = "⁦";

	it("strips direction controls from object KEYS as well as values", () => {
		const html = renderToStaticMarkup(
			<StructuredReadResult
				value={{ [`status${RLO}`]: `ok${LRI}`, plain: "fine" }}
			/>,
		);
		expect(html).not.toContain(RLO);
		expect(html).not.toContain(LRI);
		expect(html).toContain("fine");
	});

	it("strips them at every depth, including inside arrays", () => {
		const html = renderToStaticMarkup(
			<StructuredReadResult
				value={[{ nested: { deep: `a${RLO}b` } }, `top${LRI}`]}
			/>,
		);
		expect(html).not.toContain(RLO);
		expect(html).not.toContain(LRI);
	});
});
