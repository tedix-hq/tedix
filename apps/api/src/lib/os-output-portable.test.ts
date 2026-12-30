import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { renderOsDocumentMarkdown } from "@tedix/api-contract/utils/os-output-markdown";
import { readOfficeFile } from "@tedix/api-contract/utils/office-file-read";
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
	it("exports one cover crop to HTML and native DrawingML without changing the frame", async () => {
		const content = deck([
			`data:image/svg+xml;base64,${btoa('<svg width="400" height="100"></svg>')}`,
		]);
		const image = content.deck!.slides[0]!.elements[0]!;
		image.props = { cropZoom: 2, focalPoint: { x: 0.25, y: 0.8 } };
		const html = renderOsOutputHtml(
			{ kind: "presentation", title: "Crop" },
			{ content, revision: 1, createdAt: "today" },
		);
		expect(html).toContain("transform:scale(2);transform-origin:25% 80%");
		const parts = unzipSync(await buildPptx(content));
		expect(strFromU8(parts["ppt/slides/slide1.xml"]!)).toContain(
			'<a:srcRect l="18750" r="56250" t="40000" b="10000"/>',
		);
	});
	it("exports brand as a master with a linked layout and reads it back", async () => {
		const content = deck([]);
		const canvas = content.deck!;
		canvas.theme = {
			background: "#dff2ef",
			foreground: "#142c2c",
			accent: "#257b70",
			headingFont: "Georgia",
			bodyFont: "Arial",
			footer: "Studio & Co",
			slideNumbers: true,
		};
		canvas.logo = {
			src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
			position: "bottom-left",
			showOnCover: false,
		};
		const title = {
			id: "heading",
			type: "title" as const,
			x: 115,
			y: 100,
			width: 800,
			height: 90,
			text: "Studio report",
			style: {},
		};
		canvas.layouts = [
			{ id: "report", name: "Studio & Co", placeholders: [title] },
		];
		const slide = canvas.slides[0]!;
		slide.layoutId = "report";
		slide.background = canvas.theme.background!;
		slide.elements = [{ ...title, id: "slide-title", placeholderId: title.id }];
		const bytes = await buildPptx(content);
		const parts = unzipSync(bytes);
		expect(strFromU8(parts["ppt/slideMasters/slideMaster1.xml"]!)).toContain(
			"Studio &amp; Co",
		);
		expect(strFromU8(parts["ppt/slideLayouts/slideLayout2.xml"]!)).toContain(
			'<p:ph type="title" idx="1"/>',
		);
		expect(strFromU8(parts["ppt/slides/_rels/slide1.xml.rels"]!)).toContain(
			"../slideLayouts/slideLayout2.xml",
		);
		const slidePart = "ppt/slides/slide1.xml";
		parts[slidePart] = strToU8(
			strFromU8(parts[slidePart]!).replace(/<p:sp>.*?<\/p:sp>/, (shape) =>
				shape.replace(/<a:xfrm\b[^>]*>.*?<\/a:xfrm>/, ""),
			),
		);
		const imported = await readOfficeFile(zipSync(parts), "pptx", {
			forEditableCopy: true,
		});
		expect(imported).toMatchObject({
			kind: "slides",
			slides: [
				{
					elements: expect.arrayContaining([
						expect.objectContaining({
							type: "title",
							text: title.text,
							x: 115,
							y: 100,
							width: 800,
							height: 90,
						}),
					]),
				},
			],
			slideBrand: {
				theme: {
					background: "#dff2ef",
					foreground: "#142c2c",
					accent: "#257b70",
					headingFont: "Georgia",
					bodyFont: "Arial",
				},
				logo: {
					src: canvas.logo.src,
					position: "bottom-left",
					showOnCover: false,
				},
			},
		});
		const layoutPart = "ppt/slideLayouts/slideLayout2.xml";
		const masterPart = "ppt/slideMasters/slideMaster1.xml";
		const layoutXml = strFromU8(parts[layoutPart]!);
		const placeholder = layoutXml.match(/<p:sp>.*?<\/p:sp>/)?.[0];
		if (!placeholder)
			throw new Error("Expected the exported layout placeholder");
		parts[layoutPart] = strToU8(
			layoutXml.replace(
				placeholder,
				placeholder.replace(/<a:xfrm\b[^>]*>.*?<\/a:xfrm>/, ""),
			),
		);
		parts[masterPart] = strToU8(
			strFromU8(parts[masterPart]!).replace(
				"</p:spTree>",
				`${placeholder.replace('x="1168400"', 'x="2184400"')}</p:spTree>`,
			),
		);
		const fromMaster = await readOfficeFile(zipSync(parts), "pptx", {
			forEditableCopy: true,
		});
		expect(
			fromMaster.kind === "slides" && fromMaster.slides[0]?.elements?.[0],
		).toMatchObject({
			type: "title",
			text: title.text,
			x: 215,
			y: 100,
			width: 800,
			height: 90,
		});
	});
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
