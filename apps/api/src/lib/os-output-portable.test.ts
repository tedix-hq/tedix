import { normalizeOsOutputInput } from "@tedix/api-contract/utils/os-output-input";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { buildDocx } from "./ooxml/docx";
import type {
	OsOutputContent,
	OsRichTextNode,
} from "@tedix/api-contract/schemas/os-workspaces";
import { unzipSync, strFromU8 } from "fflate";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { renderOsDocumentMarkdown } from "@tedix/api-contract/utils/os-output-markdown";
import { renderOsOutputHtml } from "./os-output-html";
import { buildOsSheetCsv } from "./os-output-csv";
import { buildPptx } from "./ooxml/pptx";

const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
const text = (
	value: string,
	marks?: OsRichTextNode["marks"],
): OsRichTextNode => ({ type: "text", text: value, marks });
const paragraph = (...content: OsRichTextNode[]): OsRichTextNode => ({
	type: "paragraph",
	content,
});
const rich: Extract<OsOutputContent, { kind: "document" }> = {
	kind: "document",
	blocks: [{ type: "paragraph", text: "stale projection" }],
	richText: {
		type: "doc",
		content: [
			{ type: "heading", attrs: { level: 3 }, content: [text("Plan")] },
			paragraph(
				text("Bold", [{ type: "bold" }]),
				text("Italic", [{ type: "italic" }]),
				text("Strike", [{ type: "strike" }]),
				{ type: "hardBreak" },
				text("inline `code`", [{ type: "code" }]),
			),
			paragraph(
				text("Link", [
					{ type: "link", attrs: { href: "https://example.test/?a=1&b=2" } },
				]),
			),
			paragraph(
				text("Styled", [
					{ type: "underline" },
					{ type: "highlight", attrs: { color: "#ffee00" } },
					{
						type: "textStyle",
						attrs: {
							fontFamily: "Georgia",
							fontSize: "20px",
							color: "#123456",
						},
					},
				]),
			),
			{
				type: "bulletList",
				content: [
					{
						type: "listItem",
						content: [
							paragraph(text("First")),
							{
								type: "orderedList",
								attrs: { start: 4 },
								content: [
									{ type: "listItem", content: [paragraph(text("Nested"))] },
								],
							},
						],
					},
				],
			},
			{ type: "blockquote", content: [paragraph(text("Quote"))] },
			{
				type: "codeBlock",
				attrs: { language: "ts" },
				content: [text("const x = `a`;\n```", [{ type: "bold" }])],
			},
			{ type: "horizontalRule" },
			{
				type: "image",
				attrs: {
					src: `data:image/png;base64,${png}`,
					alt: 'Proof "image"',
					width: 120,
					height: 80,
				},
			},
		],
	},
};

describe("portable document exports", () => {
	it("retains rich nodes and marks in Markdown rather than the semantic projection", () => {
		const md = renderOsDocumentMarkdown(rich);
		for (const value of [
			"### Plan",
			"**Bold**",
			"*Italic*",
			"~~Strike~~",
			"  \n",
			"`` inline `code` ``",
			"[Link](<https://example.test/?a=1&b=2>)",
			"<u>Styled</u>",
			"<mark",
			"font-size:20px",
			"- First",
			"  4. Nested",
			"> Quote",
			"````ts\nconst x = `a`;\n```\n````",
			"---",
			"<img",
			'width="120"',
		])
			expect(md).toContain(value);
		expect(md).not.toContain("stale projection");
	});
	it("retains rich nodes, links, styles and image dimensions in HTML", () => {
		const html = renderOsOutputHtml(
			{ kind: "document", title: "Plan" },
			{ revision: 1, createdAt: "2026-10-15", content: rich },
		);
		for (const value of [
			"<h3>Plan</h3>",
			"<strong>Bold</strong>",
			"<em>Italic</em>",
			"<s>Strike</s>",
			"<br>",
			'<ol start="4">',
			"<blockquote>",
			'<pre><code data-language="ts">',
			"<hr>",
			'alt="Proof &quot;image&quot;"',
			'height="80"',
		])
			expect(html).toContain(value);
		expect(html).not.toContain("stale projection");
	});
	it("escapes HTML and Markdown and rejects executable links and image URLs", () => {
		const content = {
			...rich,
			richText: {
				type: "doc" as const,
				content: [
					paragraph(
						text("<script>*x*", [
							{ type: "link", attrs: { href: "javascript:alert(1)" } },
						]),
					),
					{ type: "image", attrs: { src: "javascript:alert(2)" } },
				],
			},
		};
		expect(renderOsDocumentMarkdown(content)).toContain("\\<script\\>\\*x\\*");
		expect(renderOsDocumentMarkdown(content)).not.toContain("javascript:");
		const html = renderOsOutputHtml(
			{ kind: "document", title: "Safe" },
			{ revision: 1, createdAt: "today", content },
		);
		expect(html).toContain("&lt;script&gt;*x*");
		expect(html).not.toContain("javascript:");
	});
	it("exports every semantic fallback block when richText is absent", () => {
		expect(
			renderOsDocumentMarkdown({
				kind: "document",
				blocks: [
					{ type: "heading", level: 1, text: "Title" },
					{ type: "paragraph", text: "Body" },
					{ type: "quote", text: "One\nTwo" },
					{ type: "list", ordered: true, items: ["A", "B"] },
					{ type: "code", language: "js", text: "let a=1" },
				],
			}),
		).toBe(
			"# Title\n\nBody\n\n> One\n> Two\n\n1. A\n2. B\n\n```js\nlet a=1\n```\n",
		);
	});
});

describe("CSV exports", () => {
	it("writes RFC4180 quoting, Unicode, empty cells, booleans and CRLF", async () => {
		const result = await buildOsSheetCsv(
			canonicalizeOutputContent({
				kind: "sheet",
				columns: ["Name", "Value", "Empty"],
				rows: [
					["Café, Inc", 'a"b\nc', null],
					[true, 42, ""],
				],
			}),
		);
		expect(result.extension).toBe("csv");
		expect(strFromU8(result.bytes)).toBe(
			'Name,Value,Empty\r\n"Café, Inc","a""b\nc",\r\ntrue,42,\r\n',
		);
	});
	it("exports all sheets, cached values and unique safe filenames in one ZIP", async () => {
		const result = await buildOsSheetCsv({
			kind: "sheet",
			columns: ["stale"],
			rows: [],
			workbook: {
				activeSheetId: "b",
				sheets: ["a", "b"].map((id, index) => ({
					id,
					name: "../Duplicate",
					columns: [{ id: "c", label: "Total", width: 120 }],
					rows: [[{ input: "=SUM(1,2)", value: 3 + index }]],
					frozenRows: 0,
					frozenColumns: 0,
				})),
			},
		});
		expect(result.extension).toBe("zip");
		const files = unzipSync(result.bytes);
		expect(Object.keys(files)).toEqual([
			"1-___Duplicate.csv",
			"2-___Duplicate.csv",
		]);
		expect(Object.values(files).map((bytes) => strFromU8(bytes))).toEqual([
			"Total\r\n3\r\n",
			"Total\r\n4\r\n",
		]);
	});
});

function deck(
	srcs: string[],
): Extract<OsOutputContent, { kind: "presentation" }> {
	return {
		kind: "presentation",
		slides: [],
		deck: {
			width: 1200,
			height: 675,
			activeSlideId: "s",
			slides: [
				{
					id: "s",
					name: "Proof",
					layout: "blank",
					background: "#ffffff",
					elements: srcs.map((src, index) => ({
						id: `i${index}`,
						type: src.includes("svg+xml") ? "svg" : "image",
						x: 20,
						y: 30,
						width: 200,
						height: 100,
						style: { rotation: 15 },
						src,
					})),
				},
			],
		},
	};
}
describe("PPTX images", () => {
	afterEach(() => vi.unstubAllGlobals());
	it("fetches public raster images through the guarded loader and deduplicates requests", async () => {
		const fetch = vi.fn().mockResolvedValue(
			new Response(
				Uint8Array.from(atob(png), (c) => c.charCodeAt(0)),
				{ headers: { "content-type": "image/png" } },
			),
		);
		vi.stubGlobal("fetch", fetch);
		const files = unzipSync(
			await buildPptx(
				deck([
					"https://example.test/image.png",
					"https://example.test/image.png",
				]),
			),
		);
		expect(files["ppt/media/image1.png"]).toBeDefined();
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("rejects private network images before fetching", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		await expect(
			buildPptx(deck(["https://127.0.0.1/image.png"])),
		).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});
	it("embeds deduplicated PNG and JPEG with resolvable relationships and contained dimensions", async () => {
		// A minimal JPEG SOF header carries a 2x1 frame for geometry validation.
		const jpeg = btoa(
			String.fromCharCode(
				255,
				216,
				255,
				192,
				0,
				17,
				8,
				0,
				1,
				0,
				2,
				3,
				1,
				17,
				0,
				2,
				17,
				0,
				3,
				17,
				0,
				255,
				217,
			),
		);
		const files = unzipSync(
			await buildPptx(
				deck([
					`data:image/png;base64,${png}`,
					`data:image/jpeg;base64,${jpeg}`,
					`data:image/png;base64,${png}`,
				]),
			),
		);
		expect(
			Object.keys(files).filter((name) => name.startsWith("ppt/media/")),
		).toEqual(["ppt/media/image1.png", "ppt/media/image2.jpeg"]);
		expect(files["ppt/media/image1.png"]).toEqual(
			Uint8Array.from(atob(png), (c) => c.charCodeAt(0)),
		);
		const xml = strFromU8(files["ppt/slides/slide1.xml"]!);
		expect(xml.match(/<p:pic>/g)).toHaveLength(3);
		expect(xml).toContain('x="711200" y="304800"');
		expect(xml).toContain('cx="1016000" cy="1016000"');
		expect(xml).toContain('rot="900000"');
		const rels = strFromU8(files["ppt/slides/_rels/slide1.xml.rels"]!);
		expect(rels).toContain('Id="image2"');
		expect(rels).toContain('Target="../media/image1.png"');
		expect(strFromU8(files["[Content_Types].xml"]!)).toContain(
			'ContentType="image/jpeg"',
		);
	});
	it("packages slide SVG artwork with a PNG fallback", async () => {
		const artwork =
			'<svg viewBox="0 0 200 100"><rect width="200" height="100" fill="red"/></svg>';
		const source = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(artwork)}`;
		const fallback = Uint8Array.from(atob(png), (character) =>
			character.charCodeAt(0),
		);
		const rasterize = vi.fn(async () => fallback);
		const files = unzipSync(
			await buildPptx(deck([source, source]), {}, rasterize),
		);
		expect(rasterize).toHaveBeenCalledTimes(1);
		expect(files["ppt/media/image1.png"]).toEqual(fallback);
		expect(strFromU8(files["ppt/media/image1.svg"]!)).toContain(
			'xmlns="http://www.w3.org/2000/svg"',
		);
		const slide = strFromU8(files["ppt/slides/slide1.xml"]!);
		expect(slide).toContain('<a:blip r:embed="image0">');
		expect(slide).toContain('r:embed="image0Svg"');
		const rels = strFromU8(files["ppt/slides/_rels/slide1.xml.rels"]!);
		expect(rels).toContain('Target="../media/image1.png"');
		expect(rels).toContain('Target="../media/image1.svg"');
		expect(files["export-notes.txt"]).toBeUndefined();
	});
	it("preserves the built-in dot grid in PPTX with no browser binding", async () => {
		const content = deck([]);
		content.deck!.slides[0]!.dotGridOpacity = 0.3;
		const files = unzipSync(await buildPptx(content));
		expect(strFromU8(files["ppt/media/image1.svg"]!)).toContain(
			'<pattern id="dots"',
		);
		expect(files["ppt/media/image1.png"]).toBeDefined();
	});
	it("rejects invalid raster bytes instead of silently dropping images", async () => {
		await expect(
			buildPptx(deck(["data:image/png;base64,YmFk"])),
		).rejects.toThrow("Invalid PPTX image bytes");
	});
});

it("exports checklist items as native Word controls with distinct IDs", async () => {
	const file = await buildDocx(
		{
			kind: "document",
			blocks: [
				{
					type: "checklist",
					items: [
						{ text: "Finish draft", checked: true },
						{ text: "Publish", checked: false },
					],
				},
			],
		},
		"Checklist",
	);
	const xml = strFromU8(unzipSync(file)["word/document.xml"]!);
	expect(xml).toContain('mc:Ignorable="w14"');
	expect(xml).toContain(
		'<w:id w:val="1"/><w14:checkbox><w14:checked w14:val="1"/>',
	);
	expect(xml).toContain(
		'<w:id w:val="2"/><w14:checkbox><w14:checked w14:val="0"/>',
	);
	expect(xml).toContain("Finish draft");
	expect(xml).toContain("Publish");
});

describe("PPTX bullet parity", () => {
	it.each([false, true])(
		"matches trimmed screen items and hanging spacing (compact=%s)",
		async (compact) => {
			const content = deck([]);
			const bullet = {
				id: "bullets",
				type: "bullet" as const,
				x: 20,
				y: 30,
				width: 800,
				height: 300,
				style: {},
				props: { compact },
				text: "  First  \n\n   Second   \n",
			};
			content.deck!.slides[0]!.elements.push(bullet, {
				...bullet,
				id: "plain",
				type: "text",
				text: "  preserve spaces  ",
			});
			const files = unzipSync(await buildPptx(content));
			const xml = strFromU8(files["ppt/slides/slide1.xml"]!);
			expect(
				[...xml.matchAll(/<a:t(?: [^>]*)?>(.*?)<\/a:t>/g)].map(
					(match) => match[1],
				),
			).toEqual(["First", "Second", "  preserve spaces  "]);
			expect(xml).toContain('marL="182880" indent="-182880"');
			expect(xml).toContain(`<a:spcPts val="${compact ? 640 : 800}"/>`);
			expect(xml).toContain(`<a:spcPct val="${compact ? 145000 : 150000}"/>`);
		},
	);
});

it("exports native document tables to Markdown, HTML and Word", async () => {
	const content = normalizeOsOutputInput(
		"| Name | Goal |\n| --- | ---: |\n| **Factory** | [Ship](https://example.test) |\n| A \\| B | <script> |",
	);
	if (content.kind !== "document") throw new Error("document expected");
	const markdown = renderOsDocumentMarkdown(content);
	expect(markdown).toContain("| Name | Goal |\n| --- | ---: |");
	expect(markdown).toContain("**Factory**");
	expect(markdown).toContain("A \\| B");
	const html = renderOsOutputHtml(
		{ kind: "document", title: "Plan" },
		{ revision: 1, createdAt: "today", content },
	);
	expect(html).toContain("<table");
	expect(html).toContain("<th ");
	expect(html).toContain("<strong>Factory</strong>");
	expect(html).not.toContain("<script>");
	const files = unzipSync(await buildDocx(content, "Plan"));
	const xml = strFromU8(files["word/document.xml"]!);
	expect(xml).toContain("<w:tbl>");
	expect(xml).toContain("<w:tblHeader/>");
	expect(xml).toContain("<w:tr>");
	expect(xml).toContain("<w:tc>");
	expect(xml).toContain("Factory");
	expect(xml).toContain('w:val="right"');
	expect(xml).toContain("<w:b/>");
});

it("carries document typeface and full width into HTML, PDF source and Word", async () => {
	const content: Extract<OsOutputContent, { kind: "document" }> = {
		kind: "document",
		blocks: [{ type: "paragraph", text: "Wide serif copy" }],
		appearance: { typeface: "serif", wide: true },
	};
	const html = renderOsOutputHtml(
		{ kind: "document", title: "Plan" },
		{ revision: 1, createdAt: "today", content },
	);
	expect(html).toContain("font-family:ui-serif, Georgia");
	expect(html).toContain("font-size:18px;line-height:1.6");
	expect(html).toContain("max-width:980px");
	const files = unzipSync(await buildDocx(content, "Plan"));
	const styles = strFromU8(files["word/styles.xml"]!);
	const document = strFromU8(files["word/document.xml"]!);
	expect(styles).toContain('w:ascii="Georgia"');
	expect(styles).toContain('w:sz w:val="27"');
	expect(document).toContain('w:orient="landscape"');
	expect(document).toContain('w:right="540"');
});
