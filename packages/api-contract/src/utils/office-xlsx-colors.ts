import {
	attr,
	childElements,
	firstChild,
	firstDescendant,
	type XmlElement,
} from "./office-xml";

// SpreadsheetML's default indexed palette. Indices 64 and 65 are system colors.
const INDEXED = [
	"000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF",
	"000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF",
	"800000 008000 000080 808000 800080 008080 C0C0C0 808080",
	"9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF",
	"000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF",
	"00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99",
	"3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696",
	"003366 339966 003300 333300 993300 993366 333399 333333",
]
	.join(" ")
	.split(" ");

// SpreadsheetML indexes light/dark in a different order from the theme XML.
const THEME = [
	"lt1",
	"dk1",
	"lt2",
	"dk2",
	"accent1",
	"accent2",
	"accent3",
	"accent4",
	"accent5",
	"accent6",
	"hlink",
	"folHlink",
];

function rgb(value: string | undefined) {
	return value && /^(?:[0-9a-f]{2})?[0-9a-f]{6}$/i.test(value)
		? value.slice(-6).toLowerCase()
		: undefined;
}

function withTint(color: string, tint: number): string {
	if (!Number.isFinite(tint) || tint < -1 || tint > 1 || tint === 0)
		return `#${color}`;
	const channels = color
		.match(/../g)!
		.map((pair) => Number.parseInt(pair, 16) / 255);
	const lightness = (Math.max(...channels) + Math.min(...channels)) / 2;
	const tinted =
		tint < 0 ? lightness * (1 + tint) : lightness + (1 - lightness) * tint;
	// Scale each channel around the new lightness, preserving hue and saturation.
	const chroma = Math.min(lightness, 1 - lightness);
	const scale = chroma ? Math.min(tinted, 1 - tinted) / chroma : 0;
	return `#${channels
		.map((channel) =>
			Math.round(255 * (tinted + (channel - lightness) * scale))
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;
}

export type XlsxColor = (element: XmlElement | undefined) => string | undefined;

export function xlsxColor(styles: XmlElement, theme?: XmlElement): XlsxColor {
	const scheme = theme && firstDescendant(theme, "clrScheme");
	const themeColors = THEME.map((key) => {
		const slot = scheme && firstChild(scheme, key);
		const direct = slot && firstChild(slot, "srgbClr");
		const system = slot && firstChild(slot, "sysClr");
		return rgb(
			direct ? attr(direct, "val") : system && attr(system, "lastClr"),
		);
	});
	const palette = firstDescendant(styles, "indexedColors");
	const indexed = palette && childElements(palette, "rgbColor");
	return (element) => {
		if (!element || /^(1|true)$/i.test(attr(element, "auto") ?? ""))
			return undefined;
		const index = Number(attr(element, "indexed"));
		const custom = indexed?.[index];
		const color =
			rgb(attr(element, "rgb")) ??
			themeColors[Number(attr(element, "theme"))] ??
			(custom && index < INDEXED.length
				? rgb(attr(custom, "rgb"))
				: INDEXED[index]?.toLowerCase());
		return color && withTint(color, Number(attr(element, "tint")));
	};
}
