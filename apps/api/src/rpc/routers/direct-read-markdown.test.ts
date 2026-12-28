import { expect, it } from "vite-plus/test";
import { directReadMarkdown } from "./direct-read-markdown";

it("shows records as a table and keeps tool text from becoming Markdown", () => {
	const text = directReadMarkdown({
		total: 2,
		beds: [
			{ name: "[Fern](https://example.com)", note: "a|b\nc" },
			{ name: "Rose" },
		],
	});
	expect(text).toContain("- **total**: 2");
	expect(text).toContain("| name | note |");
	expect(text).toContain("| \\[Fern\\](https://example.com) | a\\|b c |");
	expect(text).toContain("| Rose | — |");
});
