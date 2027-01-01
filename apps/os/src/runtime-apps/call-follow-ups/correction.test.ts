import { expect, it } from "vite-plus/test";
import { correctSummary, correctText, nameMatcher } from "./correction";

it("keeps longer names and already corrected names when the old name spans formatting runs", () => {
	const bold = [{ type: "bold" }];
	const paragraph = {
		type: "paragraph",
		content: [
			{ type: "text", text: "Ask " },
			{ type: "text", text: "Ja", marks: bold },
			{ type: "text", text: "ne and Janet. Jane Smith is copied." },
		],
	};
	const matcher = nameMatcher("Jane", "Jane Smith");
	const { changes, content } = correctSummary(
		{ kind: "document", richText: { type: "doc", content: [paragraph] } },
		matcher,
		"Jane Smith",
	);
	expect(changes).toEqual([
		{
			before: "Ask Jane and Janet. Jane Smith is copied.",
			after: "Ask Jane Smith and Janet. Jane Smith is copied.",
		},
	]);
	expect(content.richText.content[0]?.content).toEqual([
		paragraph.content[0],
		{ type: "text", text: "Jane Smith", marks: bold },
		{ type: "text", text: " and Janet. Jane Smith is copied." },
	]);
	expect(correctSummary(content, matcher, "Jane Smith").changes).toEqual([]);
	expect(
		correctText(
			"Ask [Jane](https://example.test/Jane), not `Jane`.",
			matcher,
			"Jane Smith",
		),
	).toBe("Ask [Jane Smith](https://example.test/Jane), not `Jane`.");
});
