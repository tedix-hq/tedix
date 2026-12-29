import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { strFromU8, unzipSync } from "fflate";
import { renderOsDocumentMarkdown } from "@tedix/api-contract/utils/os-output-markdown";
import { renderOsOutputHtml } from "./os-output-html";
import { buildPptx } from "./ooxml/pptx";
import { presentationImageDimensions } from "./ooxml/presentation-image";

const text = (
	value: string,
	marks?: OsRichTextNode["marks"],
): OsRichTextNode => ({ type: "text", text: value, marks });
const paragraph = (...content: OsRichTextNode[]): OsRichTextNode => ({
	type: "paragraph",
	content,
});

describe("portable document exports", () => {
	it("escapes HTML and Markdown and rejects executable links and image URLs", () => {
		const content: Extract<OsOutputContent, { kind: "document" }> = {
			kind: "document",
			blocks: [],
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
it("uses the same connector endpoints for PDF rendering and native PowerPoint links", async () => {
	const content = deck([]);
	const slide = content.deck!.slides[0]!;
	slide.elements.push(
		{
			id: "arrow",
			type: "arrow",
			x: 100,
			y: 100,
			width: 200,
			height: 56,
			style: {},
			props: {
				from: { x: 100, y: 150 },
				to: { x: 300, y: 150 },
				toAttachment: { shapeId: "oval", side: "left" },
				arrowhead: "none",
			},
		},
		{
			id: "oval",
			type: "shape",
			x: 600,
			y: 100,
			width: 200,
			height: 100,
			style: {},
			props: { kind: "ellipse" },
		},
	);
	const html = renderOsOutputHtml(
		{ kind: "presentation", title: "Connector" },
		{ content, createdAt: "today", revision: 1 },
	);
	expect(html).toContain('<path d="M 16 28 L 516 28"');
	const parts = unzipSync(await buildPptx(content));
	const xml = strFromU8(parts["ppt/slides/slide1.xml"]!);
	expect(xml).toMatch(
		/<p:cxnSp>.*?<a:endCxn id="3" idx="2"\/>.*?<a:ext cx="5080000" cy="1"\/>.*?<\/p:cxnSp>/,
	);
	expect(xml).not.toContain("<a:tailEnd");
});

describe("PPTX images", () => {
	afterEach(() => vi.unstubAllGlobals());
	it("reads JPEG dimensions from an arithmetic-coded frame header", () => {
		// SOI, SOF9 (one 320×240 component), EOI.
		const jpeg = Uint8Array.of(
			0xff,
			0xd8,
			0xff,
			0xc9,
			0x00,
			0x0b,
			0x08,
			0x00,
			0xf0,
			0x01,
			0x40,
			0x01,
			0x01,
			0x11,
			0x00,
			0xff,
			0xd9,
		);
		const source = `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;
		expect(presentationImageDimensions(source)).toEqual({
			width: 320,
			height: 240,
		});
	});
	it("rejects private network images before fetching", async () => {
		const fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		await expect(
			buildPptx(deck(["https://127.0.0.1/image.png"])),
		).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});
	it("rejects invalid raster bytes instead of silently dropping images", async () => {
		await expect(
			buildPptx(deck(["data:image/png;base64,YmFk"])),
		).rejects.toThrow("Invalid PPTX image bytes");
	});
});
