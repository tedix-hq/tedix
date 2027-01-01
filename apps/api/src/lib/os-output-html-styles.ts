import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import {
	DOCUMENT_LETTER_CSS,
	documentLookCss,
	documentPageCss,
	documentTextArea,
} from "@tedix/api-contract/utils/os-document-look";
import { parseSlideText } from "@tedix/api-contract/utils/presentation-style";

const INLINE_CSS = `
	:root { color-scheme: light; }
	* { box-sizing: border-box; }
	body { margin: 0; padding: 2rem 2.5rem; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: #1a1a1a; background: #ffffff; line-height: 1.55; }
	header.export-header { border-bottom: 2px solid #1a1a1a; padding-bottom: 0.75rem; margin-bottom: 1.5rem; }
	header.export-header h1 { margin: 0 0 0.25rem; font-size: 1.6rem; }
	header.export-header .meta { margin: 0; font-size: 0.8rem; color: #555555; }
	article h1, article h2, article h3, article h4 { margin: 1.4em 0 0.5em; line-height: 1.25; }
	article p { margin: 0.6em 0; }
	blockquote { margin: 0.8em 0; padding: 0.2em 1em; border-left: 3px solid #999999; color: #444444; }
	pre { background: #f4f4f4; border: 1px solid #dddddd; border-radius: 4px; padding: 0.8em 1em; overflow-x: auto; page-break-inside: avoid; }
	sup, sub { font-size: .75em; line-height: 0; }
	code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85em; white-space: pre-wrap; word-break: break-word; }
	table { border-collapse: collapse; width: 100%; font-size: 0.85rem; }
	th, td { border: 1px solid #cccccc; padding: 0.35em 0.6em; text-align: left; vertical-align: top; }
	th { background: #f0f0f0; }
	td.num { text-align: right; font-variant-numeric: tabular-nums; }
	tr { page-break-inside: avoid; }
	section.slide { page-break-after: always; break-after: page; padding: 1.5rem 0; min-height: 60vh; border-bottom: 1px solid #dddddd; }
	section.slide:last-of-type { page-break-after: auto; break-after: auto; border-bottom: none; }
	section.sheet { page-break-after: always; break-after: page; }
	section.sheet:last-of-type { page-break-after: auto; break-after: auto; }
	section.canvas-slide { position: relative; width: 1200px; height: 675px; overflow: hidden; page-break-after: always; break-after: page; transform-origin: top left; }
	section.canvas-slide:last-of-type { page-break-after: auto; break-after: auto; }
	section.canvas-slide img { width: 100%; height: 100%; object-fit: contain; max-width: 100%; }
	article img { max-width: 100%; height: auto; object-fit: contain; }
	article h1 { font-size:26px; font-weight:600; }
	article h1.doc-title { font-size:30px; letter-spacing:-0.02em; }
	article h2 { font-size:21px; font-weight:600; }
	article h3 { font-size:17px; font-weight:600; }
	article a { color:#1267c4; text-decoration:underline; }
	section.slide h2 { margin: 0 0 0.75rem; font-size: 1.4rem; }
	@page { size: A4; margin: 1.5cm; }
`;

// Match the authored canvas rather than fitting a slide into a document page.
const PRESENTATION_CSS = `
	@page { size: 1200px 675px; margin: 0; }
	html, body { width: 1200px; margin: 0; padding: 0; line-height: 1.5; }
	section.slide, section.canvas-slide { width: 1200px; height: 675px; min-height: 0; border: 0; overflow: hidden; break-inside: avoid; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
	section.slide { padding: 60px 70px; font-size: 28px; }
	section.slide h2 { font-size: 44px; }
`;

// Mirrors the editor's .tiptap rules in apps/os/src/gadgets/doc-client.ts with
// the editor's theme variables resolved to fixed light-mode colors.
const DOCUMENT_CSS = `
	article { line-height: 1.62; overflow-wrap: anywhere; }
	article > :first-child { margin-top: 0; }
	article p { margin: 0 0 .8em; }
	article :is(p, h1, h2, h3, h4) { white-space: pre-wrap; }
	article h1 { font-size: 1.875em; line-height: 1.22; font-weight: 680; letter-spacing: -.024em; margin: 1.3em 0 .4em; }
	article h2 { font-size: 1.4em; line-height: 1.3; font-weight: 640; letter-spacing: -.016em; margin: 1.3em 0 .35em; }
	article h3 { font-size: 1.15em; line-height: 1.4; font-weight: 620; margin: 1.2em 0 .3em; }
	article h4 { font-size: 1em; line-height: 1.4; font-weight: 620; margin: 1.2em 0 .3em; }
	article h1.doc-title { font-size: 2.3em; font-weight: 700; }
	article blockquote { margin: 0 0 .8em; padding: 0 0 0 14px; border-left: 2px solid rgba(26,26,26,.15); color: rgba(26,26,26,.72); }
	article pre { font: 13px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace; background: rgba(26,26,26,.055); border: 0; margin: 0 0 1em; padding: 12px 14px; border-radius: 8px; white-space: pre-wrap; }
	article code { font-size: .9em; }
	article :not(pre) > code { background: rgba(26,26,26,.085); padding: .1em .3em; border-radius: 4px; }
	article hr { border: 0; border-top: 1px solid rgba(26,26,26,.15); margin: 1.6em 0; }
	article ul, article ol { margin: 0 0 .8em; padding-left: 1.5em; }
	article li p { margin: 0 0 .2em; }
	article ol ol { list-style: lower-alpha; }
	article ol ol ol { list-style: lower-roman; }
	article ol ol ol ol { list-style: decimal; }
	article ul[data-type=taskList], article ul.task-list { list-style: none; padding-left: 0; }
	article table { border-collapse: separate; border-spacing: 0; table-layout: fixed; width: 100%; font-size: inherit; margin: 0 0 1em; border: 1px solid rgba(26,26,26,.15); border-radius: 8px; overflow: hidden; }
	article th, article td { border: solid rgba(26,26,26,.08); border-width: 0 1px 1px 0; min-width: 60px; padding: 7px 10px; vertical-align: top; text-align: left; }
	article :is(th, td):last-child { border-right: 0; }
	article tr:last-child > * { border-bottom: 0; }
	article th { background: rgba(26,26,26,.035); font-weight: 600; }
	article :is(th, td) p { margin: 0; }
	article aside, article details { margin: 0 0 1em; padding: 11px 14px; border-radius: 8px; background: rgba(26,26,26,.055); border: 0; }
	article summary { font-weight: 600; }
	article :is(aside, details > div) > :last-child { margin-bottom: 0; }
	article img { border-radius: 6px; }
	article aside, article details { break-inside: avoid; }
	article .doc-caption { font-size: .875em; color: rgba(26,26,26,.62); }
	article :has(+ .doc-caption) { break-after: avoid; }
	article :is(p, h1, h2, h3, h4):has(+ .doc-workspace-photo) { break-after: avoid; }
	article .doc-workspace-photo { margin: 0 0 .8em; break-inside: avoid; }
	article .doc-workspace-photo img { display: block; max-height: 240px; }
	article .doc-workspace-photo figcaption { font-size: .875em; }
	.doc-contents { margin: 0 0 1em; }
	.doc-contents a { display: flex; align-items: baseline; gap: .4em; padding: .15em 0; color: inherit; text-decoration: none; break-inside: avoid; }
	.doc-contents a[data-level="2"] { padding-left: 1.5em; }
	.doc-contents a[data-level="3"] { padding-left: 3em; }
	.doc-contents i, .doc-contents b { display: none; }
	article tr:first-child { break-after: avoid; }
	article h1, article h2, article h3, article h4 { break-after: avoid; }
`;

/**
 * The editor shows each reader's own system font, and the server that prints
 * the page has none, so a sans document names a font the export can load.
 */
const EXPORT_SANS_FONT = "Inter";

function documentAppearanceCss(content: OsOutputContent): string {
	if (content.kind !== "document") return "";
	const typeface = content.appearance?.typeface ?? "sans";
	const [family, size, lineHeight] = {
		sans: [
			`${EXPORT_SANS_FONT}, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`,
			16,
			1.65,
		],
		serif: ['ui-serif, Georgia, Cambria, "Times New Roman", serif', 18, 1.6],
		mono: [
			"ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
			14.5,
			1.7,
		],
	}[typeface];
	const look = content.appearance?.look;
	const width =
		content.appearance?.wide || look?.orientation === "landscape" ? 980 : 700;
	// On paper the screen size is too large and the column too narrow: print
	// at five sixths (16px becomes 10pt), across the page, inside its margins.
	const printSize = Math.round((Number(size) * 500) / 6) / 100;
	const printLineHeight = Math.round((Number(lineHeight) - 0.2) * 100) / 100;
	const footer = documentPageCss(content.appearance, String(family));
	const { height } = documentTextArea(look);
	const print = `@page{size:A4;margin:2cm}${footer}
@media print {
	body{--document-scale:.8333;padding:0;font-size:${printSize}px;line-height:${printLineHeight}}
	article{line-height:${printLineHeight}}
	.doc-contents i{display:block;flex:1;border-bottom:1px dotted currentColor;opacity:.5}
	.doc-contents b{display:block;min-width:1.6em;text-align:right;font-weight:400}
	article,header.export-header{max-width:none}
	/* Let long tables fragment between rows. Screen column widths can be wider than paper. */
	article table{overflow:visible}
	article :is(th,td){padding:5px 6px;min-width:0;width:auto!important;overflow-wrap:anywhere}
	/* Reserve space for a caption or the padding of the containing block. */
	article img,.doc-letterhead img{max-height:calc(${height} - 3em);break-inside:avoid}
}`;
	const letter = look
		? `${DOCUMENT_LETTER_CSS}.doc-letterhead,.doc-letterfoot{max-width:${width}px;margin-left:auto;margin-right:auto}@media print{.doc-letterhead{max-width:none}}${documentLookCss(look, "body")}`
		: "";
	return `${DOCUMENT_CSS}body{font-family:${family};font-size:${size}px;line-height:${lineHeight}}article{line-height:${lineHeight}}article,header.export-header{max-width:${width}px;margin-left:auto;margin-right:auto}${print}${letter}`;
}

// Keep this in step with the viewer's slide-fonts.ts system-family exclusions.
const SYSTEM_FONTS = new Set([
	"serif",
	"sans-serif",
	"monospace",
	"cursive",
	"fantasy",
	"system-ui",
	"ui-sans-serif",
	"ui-serif",
	"ui-monospace",
	"ui-rounded",
	"emoji",
	"math",
	"fangsong",
	"inherit",
	"initial",
	"unset",
	"-apple-system",
	"blinkmacsystemfont",
	"segoe ui",
	"helvetica",
	"helvetica neue",
	"arial",
	"times",
	"times new roman",
	"georgia",
	"courier",
	"courier new",
	"verdana",
	"menlo",
	"monaco",
	"consolas",
	"sf mono",
	"ft kunst grotesk",
	"apercu mono pro",
	"comfortaa variable",
]);

function collectExportFonts(content: OsOutputContent, bodyFont: boolean) {
	const fonts = new Map<string, { family: string; weights: Set<number> }>();
	const add = (stack: string | undefined, weight: number) => {
		for (const part of stack?.split(",") ?? []) {
			const family = part
				.trim()
				.replace(/^(['"])(.*)\1$/, "$2")
				.trim()
				.replace(/ +/g, " ");
			if (!family || SYSTEM_FONTS.has(family.toLowerCase())) continue;
			if (!/^[A-Za-z0-9 ]{1,40}$/.test(family)) return;
			const key = family.toLowerCase();
			let font = fonts.get(key);
			if (!font && fonts.size < 6) {
				font = { family, weights: new Set() };
				fonts.set(key, font);
			}
			font?.weights.add(weight);
			return;
		}
	};
	if (content.kind === "presentation") {
		// Deck theme fonts come first so they keep their slot inside the family cap.
		for (const stack of [
			content.deck?.theme?.headingFont,
			content.deck?.theme?.bodyFont,
		])
			for (const weight of [300, 400, 500, 600, 700]) add(stack, weight);
		for (const slide of content.deck?.slides ?? []) {
			for (const { style, text, props, type } of slide.elements) {
				add(
					style.fontFamily,
					{ light: 300, normal: 400, medium: 500, semibold: 600, bold: 700 }[
						style.fontWeight ?? "normal"
					],
				);
				if (type === "card" || type === "box") {
					add(style.fontFamily, 600);
					add(style.fontFamily, 400);
				}
				if (
					parseSlideText(
						[text, props?.title, props?.body, props?.eyebrow]
							.filter(Boolean)
							.join("\n"),
					).some((part) => part.bold)
				)
					add(style.fontFamily, 700);
			}
		}
	} else if (content.kind === "document") {
		// The page's own fonts come first so they keep their slots inside the cap.
		const look = content.appearance?.look;
		for (const font of [look?.font, look?.headingFont])
			for (const weight of [400, 700]) add(font, weight);
		if (
			bodyFont &&
			!look?.font &&
			(content.appearance?.typeface ?? "sans") === "sans"
		)
			for (const weight of [400, 600, 700]) add(EXPORT_SANS_FONT, weight);
		const visit = (node: OsRichTextNode) => {
			for (const mark of node.marks ?? []) {
				if (
					mark.type === "textStyle" &&
					typeof mark.attrs?.fontFamily === "string"
				) {
					add(
						mark.attrs.fontFamily,
						node.marks?.some((mark) => mark.type === "bold") ? 700 : 400,
					);
				}
			}
			node.content?.forEach(visit);
		};
		content.richText?.content.forEach(visit);
	}
	return [...fonts.values()];
}

export function renderOutputFontLinks(
	content: OsOutputContent,
	loadBodyFont: boolean,
): string {
	return collectExportFonts(content, loadBodyFont)
		.map(({ family, weights }) => {
			const name = family.replaceAll(" ", "+");
			const base = `https://fonts.googleapis.com/css2?family=${name}`;
			return `<link rel="stylesheet" href="${base}:wght@${[...weights].sort((a, b) => a - b).join(";")}&amp;display=block" data-export-font-fallback="${base}&amp;display=block">`;
		})
		.join("\n");
}

export function outputPrintCss(content: OsOutputContent): string {
	return `${INLINE_CSS}${content.kind === "presentation" ? PRESENTATION_CSS : ""}${documentAppearanceCss(content)}`;
}
