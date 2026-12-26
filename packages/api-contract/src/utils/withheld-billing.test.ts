import { expect, it } from "vite-plus/test";
import { withoutQuotedReads } from "./withheld-billing";

const text = (value: string) => ({ type: "text", text: value });

it("takes a quoted billing read out of a saved document and leaves the rest", () => {
	const untouched = [
		{ type: "paragraph", text: "Revenue rose 12% and we spent $40 on ads." },
		{ type: "paragraph", text: "Call get_usage_limits before a long run." },
	];
	const saved = {
		blocks: [
			...untouched,
			{ type: "paragraph", text: "get_org_usage returned 4177 credits." },
			{
				type: "table",
				rows: [
					["get_usage_limits", "weekly", "41.77%"],
					["Tests", "all", "100%"],
				],
			},
		],
		richText: {
			type: "paragraph",
			content: [text("billing.get_org_usage"), text(" returned 4177 credits.")],
		},
	};
	const next = JSON.parse(withoutQuotedReads(JSON.stringify(saved)));
	expect(JSON.stringify(next)).not.toMatch(/4177|41\.77/);
	expect(next.blocks.slice(0, 2)).toEqual(untouched);
	expect(next.blocks[3].rows[0].slice(0, 2)).toEqual([
		"get_usage_limits",
		"weekly",
	]);
	expect(next.blocks[3].rows[1]).toEqual(["Tests", "all", "100%"]);

	// A body with nothing to take out keeps its bytes, and so its digest.
	const spaced = `{ "blocks": ${JSON.stringify(untouched)} }`;
	expect(withoutQuotedReads(spaced)).toBe(spaced);
	expect(withoutQuotedReads(JSON.stringify(next))).toBe(JSON.stringify(next));
});
