import { describe, expect, it } from "vite-plus/test";
import {
	rehypeStripDirectionControls,
	sanitizeUntrustedMarkdown,
	stripDirectionControls,
} from "./untrusted-text";

const CONTROLS = {
	ALM: "\u061C",
	LRM: "\u200E",
	RLM: "\u200F",
	LRE: "\u202A",
	RLE: "\u202B",
	PDF: "\u202C",
	LRO: "\u202D",
	RLO: "\u202E",
	LRI: "\u2066",
	RLI: "\u2067",
	FSI: "\u2068",
	PDI: "\u2069",
} as const;

describe("stripDirectionControls", () => {
	it("removes every bidi/direction control it names", () => {
		for (const [name, control] of Object.entries(CONTROLS)) {
			expect(stripDirectionControls(`a${control}b`), name).toBe("ab");
		}
	});
});

describe("sanitizeUntrustedMarkdown", () => {
	it("escapes angle brackets so raw HTML stays a literal transcript", () => {
		expect(sanitizeUntrustedMarkdown("<img onerror=x>")).toBe(
			"&lt;img onerror=x&gt;",
		);
	});
});

describe("rehypeStripDirectionControls", () => {
	it("strips controls from every text node, however deep", () => {
		const tree = {
			type: "root",
			children: [
				{
					type: "element",
					tagName: "p",
					properties: {},
					children: [
						{ type: "text", value: `report${CONTROLS.RLO}txt.exe` },
						{
							type: "element",
							tagName: "em",
							properties: {},
							children: [{ type: "text", value: `de${CONTROLS.RLI}ep` }],
						},
					],
				},
			],
		};
		rehypeStripDirectionControls()(tree);
		const paragraph = tree.children[0];
		expect(paragraph?.children[0]?.value).toBe("reporttxt.exe");
		expect(paragraph?.children[1]?.children?.[0]?.value).toBe("deep");
	});
});
