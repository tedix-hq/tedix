import { describe, expect, it } from "vite-plus/test";
import { OsPresentationElementSchema } from "@tedix/api-contract/schemas/os-output-presentation";
import { parseSlideText, slideElementMarkup } from "./presentation-style";

const element = OsPresentationElementSchema.parse({
	id: "text",
	type: "text",
	x: 40,
	y: 80,
	width: 500,
	height: 120,
});

describe("slide styles", () => {
	it("keeps ordinary brackets and unsafe or incomplete links literal", () => {
		const plain =
			"[draft] [bad](javascript:alert(1)) [file](file:///notes) [unfinished](https://example.test";
		const text = `${plain}\n**See [the guide](https://example.test/wiki/Guide_(book))** or [**email** us](mailto:crew@example.test)`;
		expect(
			parseSlideText(text).map(({ text, bold, href }) => [text, bold, href]),
		).toEqual([
			["[draft] ", false, undefined],
			["[bad](javascript:alert(1))", false, undefined],
			[" ", false, undefined],
			["[file](file:///notes)", false, undefined],
			[" [unfinished](https://example.test\n", false, undefined],
			["See ", true, undefined],
			["the guide", true, "https://example.test/wiki/Guide_(book)"],
			[" or ", false, undefined],
			["email", true, "mailto:crew@example.test"],
			[" us", false, "mailto:crew@example.test"],
		]);
		const markup = slideElementMarkup({ ...element, text }, "pixels", {}, true);
		expect(markup).toContain(plain);
		expect(markup).not.toMatch(/href="(?:javascript|file):/);
	});

	it("escapes all HTML delimiters and unvalidated arrow attributes", () => {
		const injection = "\"><script>alert(1)</script>&'";
		const escaped = "&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;&#39;";
		// Public rendering helpers can receive objects before schema validation.
		const markup = slideElementMarkup({
			...element,
			type: "arrow",
			width: injection as unknown as number,
			height: injection as unknown as number,
			props: { strokeWidth: injection as unknown as number, label: injection },
		});
		expect(markup).not.toContain("<script>");
		expect(markup).toContain(`stroke-width="${escaped}"`);
		expect(markup).toContain(`viewBox="0 0 ${escaped} ${escaped}"`);
	});
});
