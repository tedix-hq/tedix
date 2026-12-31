import { workbookBorderSides } from "@tedix/api-contract/utils/workbook-borders";
import type {
	OsWorkbookCellFormat,
	OsWorkbookColorRule,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	workbookExcelNumberFormat,
	type WorkbookNumberContext,
} from "@tedix/api-contract/utils/workbook-number-format";
import { color as parseCssColor } from "d3-color";
import { MAIN_NS } from "./xlsx-namespaces";
import { xmlEscape } from "./zip";

/** Hex and named CSS colors to the opaque ARGB hex OOXML expects. */
function argb(color: string | undefined): string | undefined {
	if (!color) return undefined;
	const value = color.trim();
	if (/^[0-9a-f]{6}$/i.test(value)) return `FF${value.toUpperCase()}`;
	if (!/^(?:#[0-9a-f]{3}(?:[0-9a-f]{3})?|[a-z]+)$/i.test(value)) {
		return undefined;
	}
	const parsed = parseCssColor(value);
	return parsed?.opacity === 1
		? `FF${parsed.formatHex().slice(1).toUpperCase()}`
		: undefined;
}

/**
 * The style table. Index 0 is the default cell and index 1 is the bold header
 * row; every distinct cell format in the workbook is interned after those.
 */
export class StyleTable {
	constructor(private context: WorkbookNumberContext) {}
	private numberFormats: string[] = [];
	private fonts = [
		'<font><sz val="11"/><color theme="1"/><name val="Calibri"/></font>',
		'<font><b/><sz val="11"/><color theme="1"/><name val="Calibri"/></font>',
	];
	// Indices 0 and 1 are reserved by the format: Excel rejects a fills table
	// that does not begin with `none` and `gray125`.
	private fills = [
		'<fill><patternFill patternType="none"/></fill>',
		'<fill><patternFill patternType="gray125"/></fill>',
	];
	private borders = [
		"<border><left/><right/><top/><bottom/><diagonal/></border>",
	];
	private borderIds = new Map<string, number>();
	private xfs = [
		'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
		'<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>',
	];
	private interned = new Map<string, number>();

	/** Style index for a cell format, creating the font/fill/xf if needed. */
	indexFor(format: OsWorkbookCellFormat | undefined): number {
		if (!format) return 0;
		const key = JSON.stringify([
			format.bold ?? false,
			format.italic ?? false,
			format.underline ?? false,
			format.strike ?? false,
			format.textColor ?? "",
			format.fillColor ?? "",
			format.horizontalAlign ?? "",
			format.wrap ?? false,
			format.numberFormat ?? "",
			format.decimals ?? null,
			format.currency ?? "",
			format.fontSize ?? null,
			format.fontFamily ?? "",
			workbookBorderSides.map((side) => {
				const edge = format.borders?.[side];
				return edge ? [edge.style, edge.color] : null;
			}),
		]);
		const existing = this.interned.get(key);
		if (existing !== undefined) return existing;

		const textArgb = argb(format.textColor);
		const fontParts = [
			format.bold ? "<b/>" : "",
			format.italic ? "<i/>" : "",
			format.underline ? "<u/>" : "",
			format.strike ? "<strike/>" : "",
			`<sz val="${format.fontSize === undefined ? 11 : format.fontSize * 0.75}"/>`,
			textArgb ? `<color rgb="${textArgb}"/>` : '<color theme="1"/>',
			`<name val="${xmlEscape(format.fontFamily ?? "Calibri")}"/>`,
		].join("");
		const fontId = this.fonts.push(`<font>${fontParts}</font>`) - 1;

		const fillArgb = argb(format.fillColor);
		const fillId = fillArgb
			? this.fills.push(
					`<fill><patternFill patternType="solid"><fgColor rgb="${fillArgb}"/><bgColor indexed="64"/></patternFill></fill>`,
				) - 1
			: 0;

		const code = workbookExcelNumberFormat(format, this.context);
		let numFmtId = 0;
		if (code !== "General") {
			let index = this.numberFormats.indexOf(code);
			if (index < 0) index = this.numberFormats.push(code) - 1;
			numFmtId = 164 + index;
		}
		const alignment =
			format.horizontalAlign || format.wrap
				? `<alignment${format.horizontalAlign ? ` horizontal="${format.horizontalAlign}"` : ""}${
						format.wrap ? ' wrapText="1"' : ""
					}/>`
				: "";
		const borderId = this.borderFor(format.borders);
		const attrs = [
			`numFmtId="${numFmtId}"`,
			`fontId="${fontId}"`,
			`fillId="${fillId}"`,
			`borderId="${borderId}"`,
			borderId > 0 ? 'applyBorder="1"' : "",
			'xfId="0"',
			'applyFont="1"',
			fillId > 0 ? 'applyFill="1"' : "",
			numFmtId > 0 ? 'applyNumberFormat="1"' : "",
			alignment ? 'applyAlignment="1"' : "",
		]
			.filter(Boolean)
			.join(" ");
		const index =
			this.xfs.push(
				alignment ? `<xf ${attrs}>${alignment}</xf>` : `<xf ${attrs}/>`,
			) - 1;
		this.interned.set(key, index);
		return index;
	}

	private borderFor(borders: OsWorkbookCellFormat["borders"]): number {
		if (!borders || !workbookBorderSides.some((side) => borders[side]))
			return 0;
		const edges = workbookBorderSides
			.map((side) => {
				const edge = borders[side];
				if (!edge) return `<${side}/>`;
				const ink = argb(edge.color);
				return `<${side} style="${edge.style}">${ink ? `<color rgb="${ink}"/>` : ""}</${side}>`;
			})
			.join("");
		const existing = this.borderIds.get(edges);
		if (existing !== undefined) return existing;
		const id = this.borders.push(`<border>${edges}<diagonal/></border>`) - 1;
		this.borderIds.set(edges, id);
		return id;
	}

	private looks: string[] = [];

	/** Place of a color rule's look in the table of differential styles. */
	lookFor(rule: OsWorkbookColorRule): number {
		const text = argb(rule.textColor),
			fill = argb(rule.fillColor);
		const xml =
			"<dxf>" +
			(rule.bold || text
				? `<font>${rule.bold ? "<b/>" : ""}${text ? `<color rgb="${text}"/>` : ""}</font>`
				: "") +
			(fill
				? `<fill><patternFill patternType="solid"><fgColor rgb="${fill}"/><bgColor rgb="${fill}"/></patternFill></fill>`
				: "") +
			"</dxf>";
		const existing = this.looks.indexOf(xml);
		return existing < 0 ? this.looks.push(xml) - 1 : existing;
	}

	render(): string {
		return (
			`<styleSheet xmlns="${MAIN_NS}">` +
			`<numFmts count="${this.numberFormats.length}">${this.numberFormats.map((code, index) => `<numFmt numFmtId="${164 + index}" formatCode="${xmlEscape(code)}"/>`).join("")}</numFmts>` +
			`<fonts count="${this.fonts.length}">${this.fonts.join("")}</fonts>` +
			`<fills count="${this.fills.length}">${this.fills.join("")}</fills>` +
			`<borders count="${this.borders.length}">${this.borders.join("")}</borders>` +
			'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
			`<cellXfs count="${this.xfs.length}">${this.xfs.join("")}</cellXfs>` +
			'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
			`<dxfs count="${this.looks.length}">${this.looks.join("")}</dxfs>` +
			"</styleSheet>"
		);
	}
}
