import { describe, expect, it } from "vite-plus/test";
import { OsPresentationElementSchema } from "@tedix/api-contract/schemas/os-output-presentation";
import { slideElementMarkup } from "./presentation-style";

const element = OsPresentationElementSchema.parse({
	id: "text",
	type: "text",
	x: 40,
	y: 80,
	width: 500,
	height: 120,
});

describe("slide styles", () => {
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
