import {
	attr,
	descendants,
	firstChild,
	firstDescendant,
	type XmlElement,
} from "./office-xml";

/** What a Tedix document accepts as the name of a font. */
const FONT_NAME = /^[\p{L}\p{N} ,'_-]{1,120}$/u;

/** The font each part of a Word file uses, by name. */
export function wordFonts(styles: XmlElement, theme: XmlElement) {
	const byId = new Map<string | undefined, XmlElement>();
	let heading: string | undefined;
	for (const style of descendants(styles, "style")) {
		const id = attr(style, "styleId") ?? "";
		byId.set(id, style);
		if (attr(style, "type") !== "paragraph") continue;
		if (/^(1|true|on)$/i.test(attr(style, "default") ?? ""))
			byId.set(undefined, style);
		if (
			/^heading 1$/i.test(attr(firstChild(style, "name") ?? style, "val") ?? "")
		)
			heading = id;
	}
	const own = (properties: XmlElement | undefined) => {
		const fonts = properties && firstChild(properties, "rFonts");
		if (!fonts) return undefined;
		const slot = attr(fonts, "asciiTheme") ?? attr(fonts, "hAnsiTheme");
		const scheme =
			slot &&
			firstDescendant(theme, /^major/.test(slot) ? "majorFont" : "minorFont");
		const latin = scheme && firstChild(scheme, "latin");
		const name = (
			latin
				? attr(latin, "typeface")
				: (attr(fonts, "ascii") ?? attr(fonts, "hAnsi"))
		)?.trim();
		return name && FONT_NAME.test(name) ? name : undefined;
	};
	const inherited = (id: string | undefined) => {
		let style = byId.get(id);
		for (let depth = 0; style && depth < 20; depth++) {
			const font = own(firstChild(style, "rPr"));
			if (font) return font;
			const base = firstChild(style, "basedOn");
			style = base && byId.get(attr(base, "val") ?? "");
		}
		return undefined;
	};
	const defaults = firstDescendant(styles, "rPrDefault");
	const preset = own(defaults && firstChild(defaults, "rPr"));
	/** The font of a line in this paragraph style. */
	const line = (id: string | undefined) =>
		inherited(byId.has(id) ? id : undefined) ?? preset;
	return {
		text: line(undefined),
		heading: heading === undefined ? undefined : line(heading),
		line,
		/** The font a piece of text names itself, or by its character style. */
		run(properties: XmlElement) {
			const style = firstChild(properties, "rStyle");
			return own(properties) ?? (style && inherited(attr(style, "val")));
		},
	};
}

/** Tedix writes Calibri when a document names no font of its own. */
export const isOfficeDefaultFont = (font: string) =>
	/^calibri(?: light)?$/i.test(font);
