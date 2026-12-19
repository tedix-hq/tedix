import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { StructuredReadResult } from "./chat-structured-read-result";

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

describe("StructuredReadResult reports omitted content", () => {
	it("shows the first 20 of 25 items and names the five omitted", () => {
		const items = Array.from({ length: 25 }, (_, index) => `Item ${index + 1}`);
		const html = renderToStaticMarkup(<StructuredReadResult value={items} />);

		expect(html.match(/>Item \d+</g)).toEqual(
			items.slice(0, 20).map((item) => `>${item}<`),
		);
		expect(html).toContain("5 items omitted");
	});

	it("reports fields omitted from a nested object", () => {
		const fields = Object.fromEntries(
			Array.from({ length: 41 }, (_, index) => [`Field ${index + 1}`, "value"]),
		);
		const html = renderToStaticMarkup(
			<StructuredReadResult value={{ nested: fields }} />,
		);

		expect(html.match(/>Field \d+</g)).toHaveLength(40);
		expect(html).toContain(">Field 40<");
		expect(html).not.toContain(">Field 41<");
		expect(html).toContain("1 field omitted");
	});

	it("does not report omissions when both collections fit", () => {
		const items = Array.from({ length: 20 }, (_, index) => index);
		const fields = Object.fromEntries(
			Array.from({ length: 39 }, (_, index) => [`Field ${index + 1}`, index]),
		);
		const html = renderToStaticMarkup(
			<StructuredReadResult value={{ ...fields, items }} />,
		);

		expect(html).not.toContain("omitted");
	});
});
