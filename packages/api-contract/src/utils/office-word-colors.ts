import {
	attr,
	firstChild,
	firstDescendant,
	type XmlElement,
} from "./office-xml";

const highlights = new Map(
	Object.entries({
		black: "000000",
		blue: "0000ff",
		cyan: "00ffff",
		green: "00ff00",
		magenta: "ff00ff",
		red: "ff0000",
		yellow: "ffff00",
		white: "ffffff",
		darkBlue: "000080",
		darkCyan: "008080",
		darkGreen: "008000",
		darkMagenta: "800080",
		darkRed: "800000",
		darkYellow: "808000",
		darkGray: "808080",
		lightGray: "c0c0c0",
	}),
);

const themeAliases = new Map(
	Object.entries({
		background1: "lt1",
		text1: "dk1",
		background2: "lt2",
		text2: "dk2",
		light1: "lt1",
		dark1: "dk1",
		light2: "lt2",
		dark2: "dk2",
		hyperlink: "hlink",
		followedHyperlink: "folHlink",
	}),
);

const mappingKeys = new Map([
	["background1", "bg1"],
	["text1", "t1"],
	["background2", "bg2"],
	["text2", "t2"],
]);

const hex = (value?: string) =>
	value && /^[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : undefined;

/** Theme tint and shade adjust HSL lightness, leaving hue and saturation alone. */
function adjustLightness(color: string, tint?: string, shade?: string) {
	const fraction = (value?: string) =>
		value && /^[0-9a-f]{2}$/i.test(value)
			? Number.parseInt(value, 16) / 255
			: 1;
	const channels = color.match(/../g)!.map((pair) => parseInt(pair, 16) / 255);
	const lightness = (Math.min(...channels) + Math.max(...channels)) / 2;
	const adjusted = 1 - (1 - lightness * fraction(shade)) * fraction(tint);
	const chroma = Math.min(lightness, 1 - lightness);
	const scale = chroma ? Math.min(adjusted, 1 - adjusted) / chroma : 0;
	return channels
		.map((channel) =>
			Math.round(255 * (adjusted + (channel - lightness) * scale))
				.toString(16)
				.padStart(2, "0"),
		)
		.join("");
}

export function wordColors(theme: XmlElement, settings: XmlElement) {
	const scheme = firstDescendant(theme, "clrScheme");
	const mapping = firstDescendant(settings, "clrSchemeMapping");
	const resolve = (element: XmlElement, shading = false) => {
		const direct = attr(element, shading ? "fill" : "val");
		const themeKey = attr(element, shading ? "themeFill" : "themeColor");
		if (themeKey && scheme) {
			const mapped =
				(mapping && attr(mapping, mappingKeys.get(themeKey) ?? themeKey)) ??
				themeKey;
			const slot = firstChild(scheme, themeAliases.get(mapped) ?? mapped);
			const rgb = slot && firstChild(slot, "srgbClr");
			const system = slot && firstChild(slot, "sysClr");
			const color = hex(
				rgb ? attr(rgb, "val") : system && attr(system, "lastClr"),
			);
			if (color)
				return adjustLightness(
					color,
					attr(element, shading ? "themeFillTint" : "themeTint"),
					attr(element, shading ? "themeFillShade" : "themeShade"),
				);
		}
		return hex(direct);
	};

	return (properties: XmlElement) => {
		const foreground = firstChild(properties, "color");
		const highlight = firstChild(properties, "highlight");
		const shading = firstChild(properties, "shd");
		return {
			color: foreground && resolve(foreground),
			highlight:
				(highlight && highlights.get(attr(highlight, "val") ?? "")) ??
				(shading && attr(shading, "val") !== "nil"
					? resolve(shading, true)
					: undefined),
		};
	};
}
