import type {
	OsDocumentAppearance,
	OsDocumentLook,
} from "../schemas/os-output-document";

/** Text as the inside of a double-quoted CSS string. */
function cssString(value: string): string {
	return value.replace(
		/[^A-Za-z0-9 .,;:|·()@/+\-–—äöüÄÖÜßáéíóúñÁÉÍÓÚÑ]/gu,
		(character) => `\\${character.codePointAt(0)?.toString(16)} `,
	);
}

const A4 = { width: 210, height: 297 };
const FOOTER_STYLE = "font-size:7.5pt;line-height:1.35";
const FOOTER_LINE_MM = 3.6;

const GENERIC_FONT = /^(?:ui-)?(?:sans-serif|serif|monospace)$|^system-ui$/;

/** The kind of font to show when a named one is not installed, if it names none. */
export function fontFallback(font: string): string | undefined {
	const names = font.split(",").map((name) => name.trim());
	if (names.some((name) => GENERIC_FONT.test(name))) return undefined;
	const first = names[0] ?? "";
	if (/courier|consolas|mono/i.test(first)) return "monospace";
	return /georgia|times|garamond|cambria|palatino|antiqua|baskerville|serif|merriweather|playfair|lora/i.test(
		first,
	)
		? "serif"
		: "sans-serif";
}

/** A font's name as a CSS value, with a fallback of the same kind. */
export function lookFontCss(font: string): string {
	const names = font
		.split(",")
		.map((name) => name.trim().replace(/["']/g, ""))
		.filter(Boolean);
	const css = names.map((name) =>
		GENERIC_FONT.test(name) ? name : `"${name}"`,
	);
	const fallback = fontFallback(names.join(","));
	if (fallback) css.push(fallback);
	return css.join(",");
}

/** The columns of a look's footer that hold text, or none. */
export function lookFooter(look: OsDocumentLook | undefined): string[] {
	const columns = look?.footer ?? [];
	return columns.some((text) => text.trim()) ? columns : [];
}

/** Page margins in millimeters, with room for the footer. */
export function lookMargins(look: OsDocumentLook | undefined) {
	const margins = look?.margins ?? { top: 20, right: 20, bottom: 20, left: 20 };
	const lines = Math.max(
		0,
		...lookFooter(look).map((text) => text.split("\n").length),
	);
	return {
		...margins,
		bottom: Math.max(
			margins.bottom,
			lines ? Math.ceil(lines * FOOTER_LINE_MM + 12) : 0,
		),
	};
}

/** A4 paper dimensions in millimeters. */
export function a4PageSize(landscape: boolean) {
	return landscape ? { width: A4.height, height: A4.width } : A4;
}

/** The part of the paper that text can use. */
export function documentTextArea(look: OsDocumentLook | undefined) {
	const { top, right, bottom, left } = lookMargins(look);
	const { width, height } = a4PageSize(look?.orientation === "landscape");
	return {
		width: `${width - left - right}mm`,
		height: `${height - top - bottom}mm`,
	};
}

/**
 * Fonts, colors and heading styles of a look. `scope` is the selector of the
 * element that holds the text, `sheet` that of the page around it.
 */
export function documentLookCss(
	look: OsDocumentLook | undefined,
	scope: string,
): string {
	if (!look) return "";
	const px = (size: number) => `calc(${size}px*var(--document-scale,1))`;
	const rule = (selector: string, style: Array<string | false | undefined>) => {
		const body = style.filter(Boolean).join(";");
		return body ? `${selector}{${body}}` : "";
	};
	return [
		rule(scope, [
			look.font && `font-family:${lookFontCss(look.font)}`,
			!!look.size && `font-size:${px(look.size)}`,
			`color:${look.color ?? "#1a1a1a"}`,
		]),
		rule(`${scope} :is(h1,h2,h3,h4)`, [
			look.headingFont && `font-family:${lookFontCss(look.headingFont)}`,
			`color:${look.headingColor ?? look.color ?? "#1a1a1a"}`,
		]),
		look.accentColor ? rule(`${scope} a`, [`color:${look.accentColor}`]) : "",
		...(look.headings ?? []).map(({ size, bold, italic }, index) =>
			rule(`${scope} h${index + 1}`, [
				!!size && `font-size:${px(size)}`,
				bold !== undefined && `font-weight:${bold ? 700 : 400}`,
				italic !== undefined && `font-style:${italic ? "italic" : "normal"}`,
			]),
		),
	].join("");
}

/** The letterhead and, on a screen, the footer under the text. */
export const DOCUMENT_LETTER_CSS = `.doc-letterhead{display:flex;align-items:flex-start;gap:24px;margin:0 0 2.2em;line-height:1.4}.doc-letterhead img{display:block;height:auto;max-width:60%;border-radius:0}.doc-letterhead>div{margin-left:auto;font-size:.875em;white-space:pre-line}.doc-letterhead[data-logo=right] img{order:2;margin-left:auto}.doc-letterhead[data-logo=right]>div{margin-left:0}.doc-letterhead[data-logo=center]{flex-direction:column;align-items:center}.doc-letterhead[data-logo=center]>div{margin:0;text-align:center}.doc-letterfoot{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-top:3em;padding-top:.8em;border-top:1px solid var(--letter-line,#c8c8c8);color:#5f5f5f;font-size:12px;line-height:1.4;white-space:pre-line}@media print{.doc-letterfoot{display:none}}`;

export function documentPageCss(
	appearance: OsDocumentAppearance | undefined,
	fontFamily: string,
): string {
	const { footer, pageNumbers, look } = appearance ?? {};
	const font = look?.font ? lookFontCss(look.font) : fontFamily;
	const style = `font:8pt ${font};color:#787774`;
	const columns = lookFooter(look);
	const { top, right, bottom, left } = lookMargins(look);
	// With the company's own footer, the document's line moves to the top.
	const line = columns.length ? "@top-left" : "@bottom-center";
	const number = columns.length ? "@bottom-right-corner" : "@bottom-right";
	return [
		look
			? `@page{size:A4${look.orientation === "landscape" ? " landscape" : ""};margin:${top}mm ${right}mm ${bottom}mm ${left}mm}`
			: "",
		columns.length
			? `@page{${["left", "center", "right"]
					.map(
						(place, index) =>
							`@bottom-${place}{content:"${cssString(columns[index] ?? "")}";width:33.33%;box-sizing:border-box;padding:2mm 3mm 0 0;margin-top:4mm;border-top:.5pt solid ${look?.accentColor ?? "#c8c8c8"};vertical-align:top;text-align:left;white-space:pre-line;font-family:${font};${FOOTER_STYLE};color:#5f5f5f}`,
					)
					.join("")}}`
			: "",
		footer
			? `@page{${line}{content:"${cssString(footer)}";${style}}}@page:first{${line}{content:none}}`
			: "",
		pageNumbers ? `@page{${number}{content:counter(page);${style}}}` : "",
	].join("");
}
