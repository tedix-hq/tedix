import type {
	OsRichTextDocument,
	OsRichTextNode,
} from "@tedix/api-contract/schemas/os-output-document";

// Each pair gives the light and dark shades. Legacy hex values are the
// original editor palette, and may also occur in pasted document content.
const documentPalette = [
	[
		"Gray",
		"#787774",
		"#ebebe9",
		["#595754", "#c5c2bf"],
		["#ebebe9", "#343333"],
	],
	[
		"Brown",
		"#9f6b53",
		"#f1e5df",
		["#78492f", "#e7b69a"],
		["#f1e5df", "#402e27"],
	],
	[
		"Orange",
		"#d9730d",
		"#fbe4cf",
		["#923f09", "#ffba81"],
		["#fbe4cf", "#462e1c"],
	],
	[
		"Yellow",
		"#b7891c",
		"#fbefc4",
		["#705300", "#f4d378"],
		["#fbefc4", "#40351c"],
	],
	[
		"Green",
		"#448361",
		"#ddede3",
		["#245f42", "#a4dbb8"],
		["#ddede3", "#253b30"],
	],
	[
		"Blue",
		"#337ea9",
		"#dbeaf5",
		["#235a80", "#a1d3f5"],
		["#dbeaf5", "#243746"],
	],
	[
		"Purple",
		"#9065b0",
		"#ebe3f3",
		["#644185", "#ddbcf6"],
		["#ebe3f3", "#382c48"],
	],
	[
		"Pink",
		"#c14c8a",
		"#f6dfeb",
		["#852d61", "#f6b6d9"],
		["#f6dfeb", "#432c3c"],
	],
	["Red", "#d44c47", "#fadedc", ["#962e2e", "#ffb5ad"], ["#fadedc", "#482d2e"]],
] as const;

const palette = documentPalette.map(
	([label, oldText, oldHighlight, text, highlight]) => ({
		label,
		name: `palette:${label.toLowerCase()}`,
		oldText,
		oldHighlight,
		text,
		highlight,
	}),
);

export const DOCUMENT_COLOR_OPTIONS = palette.map(({ label, name }) => ({
	label,
	name,
}));

type ColorKind = "text" | "highlight";
function paletteColor(value: string, kind: ColorKind) {
	const key = value.toLowerCase();
	return palette.find(
		({ name, oldText, oldHighlight }) =>
			key === name || key === (kind === "text" ? oldText : oldHighlight),
	);
}

export function documentColorName(value: string, kind: ColorKind): string {
	return paletteColor(value, kind)?.name ?? value;
}

export function documentColorCss(
	value: unknown,
	kind: ColorKind,
	theme: "adaptive" | "light" = "adaptive",
) {
	if (typeof value !== "string") return undefined;
	const shades = paletteColor(value, kind)?.[kind];
	if (!shades) return value;
	return theme === "light"
		? shades[0]
		: `light-dark(${shades[0]}, ${shades[1]})`;
}

/** Convert saved palette hex values before the editor reads or compares marks. */
export function migrateDocumentColors(
	document: OsRichTextDocument,
): OsRichTextDocument {
	function migrate(node: OsRichTextNode): OsRichTextNode {
		const marks = node.marks?.map((mark) => {
			const color = mark.attrs?.color;
			if (
				typeof color !== "string" ||
				(mark.type !== "highlight" && mark.type !== "textStyle")
			)
				return mark;
			const name = documentColorName(
				color,
				mark.type === "highlight" ? "highlight" : "text",
			);
			return name === color
				? mark
				: { ...mark, attrs: { ...mark.attrs, color: name } };
		});
		const content = node.content?.map(migrate);
		return { ...node, ...(marks && { marks }), ...(content && { content }) };
	}
	return { ...document, content: document.content.map(migrate) };
}
