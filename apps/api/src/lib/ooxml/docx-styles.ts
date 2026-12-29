import {
	type DocumentAssets,
	type DocumentContent,
	WORD_NS,
} from "./docx-package-types";
import { xmlEscape } from "./zip";

export const BULLET_NUM_ID = 1;
export const FIRST_ORDERED_NUM_ID = 2;

export function headingStyle(level: number): string {
	return `Heading${Math.min(Math.max(Math.trunc(level), 1), 4)}`;
}

/** The first name of a CSS font list, which is what Word asks for. */
export function wordFont(font: string | undefined): string | undefined {
	return font?.split(",")[0]?.replace(/["']/g, "").trim() || undefined;
}

export function stylesXml(content: DocumentContent): string {
	const typeface = content.appearance?.typeface ?? "sans";
	const look = content.appearance?.look;
	const [baseFont, baseSize, spacing] = {
		sans: ["Calibri", 24, 396],
		serif: ["Georgia", 27, 432],
		mono: ["Consolas", 22, 374],
	}[typeface];
	const font = xmlEscape(wordFont(look?.font) ?? String(baseFont));
	const size = look?.size ? Math.round(look.size * 1.5) : Number(baseSize);
	const color = (value: string | undefined) =>
		value ? `<w:color w:val="${value.slice(1).toUpperCase()}"/>` : "";
	const headingFont = wordFont(look?.headingFont);
	const headingRun = (level: number, defaultSize: number) => {
		const style = look?.headings?.[level - 1];
		return (
			(headingFont
				? `<w:rFonts w:ascii="${xmlEscape(headingFont)}" w:hAnsi="${xmlEscape(headingFont)}" w:cs="${xmlEscape(headingFont)}"/>`
				: "") +
			(style?.bold === false ? "" : "<w:b/>") +
			(style?.italic ? "<w:i/>" : "") +
			color(look?.headingColor) +
			`<w:sz w:val="${style?.size ? Math.round(style.size * 1.5) : defaultSize}"/>`
		);
	};
	return (
		`<w:styles xmlns:w="${WORD_NS}">` +
		`<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"/>${color(look?.color)}<w:sz w:val="${size}"/></w:rPr></w:rPrDefault>` +
		`<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="${spacing}" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
		'<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
		[1, 2, 3, 4]
			.map(
				(level) =>
					`<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>` +
					`<w:pPr><w:outlineLvl w:val="${level - 1}"/><w:spacing w:before="${
						360 - level * 40
					}" w:after="120"/></w:pPr>` +
					`<w:rPr>${headingRun(level, 36 - level * 4)}</w:rPr></w:style>`,
			)
			.join("") +
		'<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>' +
		`<w:pPr><w:outlineLvl w:val="0"/><w:spacing w:after="120"/></w:pPr><w:rPr>${headingRun(0, 45)}</w:rPr></w:style>` +
		'<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/>' +
		'<w:pPr><w:ind w:left="720"/></w:pPr><w:rPr><w:i/></w:rPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:qFormat/>' +
		'<w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:ind w:left="360"/></w:pPr>' +
		'<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="20"/></w:rPr></w:style>' +
		'<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/>' +
		'<w:pPr><w:spacing w:after="60"/><w:ind w:left="720"/><w:contextualSpacing/></w:pPr></w:style>' +
		[1, 2, 3]
			.map(
				(level) =>
					`<w:style w:type="paragraph" w:styleId="TOC${level}"><w:name w:val="toc ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="39"/>` +
					`<w:pPr><w:spacing w:after="60"/><w:ind w:left="${(level - 1) * 360}"/></w:pPr></w:style>`,
			)
			.join("") +
		'<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>' +
		`<w:rPr><w:color w:val="666666"/><w:sz w:val="${Math.round(size * 0.875)}"/></w:rPr></w:style>` +
		'<w:style w:type="paragraph" w:styleId="HorizontalRule"><w:name w:val="Horizontal Rule"/><w:basedOn w:val="Normal"/>' +
		'<w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="auto"/></w:pBdr></w:pPr></w:style>' +
		"</w:styles>"
	);
}

const ORDERED_FORMATS = ["decimal", "lowerLetter", "lowerRoman"] as const;
// Plain Unicode marks, deliberately not the Symbol-font `F0B7` trick: the
// glyph then survives in readers that never resolve the Symbol typeface.
const BULLET_MARKS = ["•", "◦", "▪"] as const;

function abstractNum(id: number, ordered: boolean): string {
	const levels = Array.from({ length: 9 }, (_unused, level) => {
		const format = ordered ? ORDERED_FORMATS[level % 3]! : "bullet";
		const text = ordered
			? `%${level + 1}.`
			: BULLET_MARKS[level % BULLET_MARKS.length]!;
		return (
			`<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="${format}"/>` +
			`<w:lvlText w:val="${xmlEscape(text)}"/><w:lvlJc w:val="left"/>` +
			`<w:pPr><w:ind w:left="${720 * (level + 1)}" w:hanging="360"/></w:pPr>` +
			"</w:lvl>"
		);
	}).join("");
	return `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>${levels}</w:abstractNum>`;
}

export function numberingXml(lists: DocumentAssets["orderedLists"]) {
	const ordered = lists.map(
		({ level, start }, index) =>
			`<w:num w:numId="${FIRST_ORDERED_NUM_ID + index}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="${level}"><w:startOverride w:val="${start}"/></w:lvlOverride></w:num>`,
	);
	return (
		`<w:numbering xmlns:w="${WORD_NS}">` +
		abstractNum(0, false) +
		abstractNum(1, true) +
		`<w:num w:numId="${BULLET_NUM_ID}"><w:abstractNumId w:val="0"/></w:num>` +
		ordered.join("") +
		"</w:numbering>"
	);
}
