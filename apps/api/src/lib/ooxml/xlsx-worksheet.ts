import { XLSX_NOTE_DRAWING_ID } from "./xlsx-comments";
import type {
	OsSheetCell,
	OsWorkbookCell,
	OsWorkbookColorRule,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { filteredRows } from "@tedix/api-contract/utils/workbook-filter";
import {
	parseWorkbookRange,
	type OsWorkbookCellRange,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { colorRuleValue } from "@tedix/api-contract/utils/workbook-color-rules";
import { repeatedValuesFormula } from "@tedix/api-contract/utils/office-xlsx-color-rules";
import {
	shownNumberFormat,
	workbookDateInputSerial,
} from "@tedix/api-contract/utils/workbook-number-format";
import {
	externalWorkbookLink,
	isWorkbookLinkFormula,
	workbookCellLink,
	workbookLinkLocation,
} from "@tedix/api-contract/utils/workbook-links";
import { choicesAt } from "@tedix/api-contract/utils/sheet-choice-lists";
import { excelFunctionNames } from "@tedix/api-contract/utils/excel-function-names";
import { MAIN_NS, REL_NS } from "./xlsx-namespaces";
import {
	columnName,
	sheetName,
	type NormalizedSheet,
} from "./xlsx-sheet-model";
import type { StyleTable } from "./xlsx-styles";
import { xmlEscape } from "./zip";

// The grid's reference grammar (apps/os/src/lib/workbook-formulas.ts): string
// literals stay untouched, and identifiers such as LOG10 are not references.
const REFERENCE =
	/("(?:[^"]|"")*")|(?<![\w.])((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Za-z]{1,3}\$?)([1-9]\d*)(?::(\$?[A-Za-z]{1,3}\$?)([1-9]\d*))?(?![\w.(])/g;

/**
 * The grid numbers its first data row 1, but the file spends row 1 on the
 * column labels. Move every row reference into a labelled sheet down by one,
 * as Excel does when a row is inserted above the data.
 */
function shiftFormulaForHeader(
	formula: string,
	ownSheet: string,
	headerRows: ReadonlyMap<string, number>,
): string {
	return formula.replace(
		REFERENCE,
		(
			whole,
			literal: string | undefined,
			prefix: string | undefined,
			firstColumn: string,
			firstRow: string,
			lastColumn: string | undefined,
			lastRow: string | undefined,
		) => {
			if (literal) return whole;
			const target = prefix
				? sheetName(
						prefix
							.slice(0, -1)
							.replace(/^'(.*)'$/, "$1")
							.replaceAll("''", "'"),
						"",
					)
				: ownSheet;
			const offset = headerRows.get(target.toLowerCase()) ?? 0;
			if (offset === 0) return whole;
			const first = `${firstColumn}${Number(firstRow) + offset}`;
			return `${prefix ?? ""}${first}${
				lastColumn ? `:${lastColumn}${Number(lastRow) + offset}` : ""
			}`;
		},
	);
}

/** One `<c>` element, or "" for a cell the sheet should simply not carry. */
function cellXml(
	reference: string,
	styleIndex: number,
	cell: OsWorkbookCell | null,
	shiftFormula: (formula: string) => string,
	choices?: string[],
): string {
	if (!cell) return "";
	const style = styleIndex > 0 ? ` s="${styleIndex}"` : "";
	const input = cell.input ?? "";
	if (choices?.includes(input)) return literalCellXml(reference, style, input);
	if (input.startsWith("=") && cell.format?.numberFormat !== "text") {
		if (
			isWorkbookLinkFormula(input) &&
			(cell.link !== undefined || !externalWorkbookLink(cell.formulaLink))
		)
			return literalCellXml(reference, style, cell.value);
		const formula = xmlEscape(excelFunctionNames(shiftFormula(input.slice(1))));
		// The cached value is what a reader shows before it recalculates; a
		// string result needs `t="str"` or Excel reads it as a number.
		const cached = cachedValueXml(cell.value);
		return `<c r="${reference}"${style}${cached.type}><f>${formula}</f>${cached.value}</c>`;
	}
	return literalCellXml(
		reference,
		style,
		cell.format?.numberFormat === "text"
			? cell.input
			: (workbookDateInputSerial(input, cell.format) ?? cell.value),
	);
}

function cachedValueXml(value: OsSheetCell): { type: string; value: string } {
	if (typeof value === "number" && Number.isFinite(value)) {
		return { type: "", value: `<v>${value}</v>` };
	}
	if (typeof value === "boolean") {
		return { type: ' t="b"', value: `<v>${value ? 1 : 0}</v>` };
	}
	if (typeof value === "string" && value.length > 0) {
		return { type: ' t="str"', value: `<v>${xmlEscape(value)}</v>` };
	}
	return { type: "", value: "" };
}

function literalCellXml(
	reference: string,
	style: string,
	value: OsSheetCell,
): string {
	if (value === null || value === undefined) {
		// An empty cell still needs its element when it carries formatting,
		// otherwise the fill or number format would be lost.
		return style ? `<c r="${reference}"${style}/>` : "";
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			return `<c r="${reference}"${style} t="e"><v>#NUM!</v></c>`;
		}
		return `<c r="${reference}"${style}><v>${value}</v></c>`;
	}
	if (typeof value === "boolean") {
		return `<c r="${reference}"${style} t="b"><v>${value ? 1 : 0}</v></c>`;
	}
	return (
		`<c r="${reference}"${style} t="inlineStr"><is><t xml:space="preserve">` +
		`${xmlEscape(value)}</t></is></c>`
	);
}

function autoFilterXml(
	sheet: NormalizedSheet,
	firstDataRow: number,
	width: number,
) {
	const filter = sheet.filter;
	if (!filter || firstDataRow + filter.row < 1 || filter.row > filter.endRow)
		return "";
	const columns = new Set(filter.columns.filter((column) => column < width));
	if (filter.columns.length && !columns.size) return "";
	const first = columns.size ? Math.min(...columns) : 0;
	const last = columns.size ? Math.max(...columns) : width - 1;
	const range = `${columnName(first)}${firstDataRow + filter.row}:${columnName(last)}${firstDataRow + filter.endRow}`;
	const rules: string[] = [];
	for (let column = first; column <= last; column++) {
		const colId = column - first;
		const tokens = filter.criteria[String(column)];
		const hideButton =
			columns.size && !columns.has(column) ? ' hiddenButton="1"' : "";
		if (!tokens?.length) {
			if (hideButton)
				rules.push(`<filterColumn colId="${colId}"${hideButton}/>`);
			continue;
		}
		const blank = tokens.includes("z:") ? ' blank="1"' : "";
		const values = new Set<string>();
		for (const token of tokens) {
			if (token.startsWith("b:"))
				values.add(token === "b:1" ? "TRUE" : "FALSE");
			else if (/^[nse]:/.test(token)) values.add(token.slice(2));
		}
		const list = [...values]
			.map((value) => `<filter val="${xmlEscape(value)}"/>`)
			.join("");
		rules.push(
			`<filterColumn colId="${colId}"${hideButton}><filters${blank}>${list}</filters></filterColumn>`,
		);
	}
	return `<autoFilter ref="${range}">${rules.join("")}</autoFilter>`;
}

const COMPARE = {
	greaterThan: ">",
	greaterOrEqual: ">=",
	lessThan: "<",
	lessOrEqual: "<=",
	equal: "=",
	notEqual: "<>",
} as const;

/** The rule as an Excel formula about the first cell of its range. */
function colorRuleFormula(
	rule: OsWorkbookColorRule,
	range: OsWorkbookCellRange,
	headerCount: number,
) {
	const firstRow = range.rowStart + 1 + headerCount;
	const cell = `${columnName(range.columnStart)}${firstRow}`;
	const value = colorRuleValue(rule.value),
		until = colorRuleValue(rule.value2);
	const quote = (text: string | number) =>
		typeof text === "number" ? text : `"${text.replaceAll('"', '""')}"`;
	switch (rule.when) {
		case "repeated":
			return repeatedValuesFormula(
				{
					firstColumn: range.columnStart,
					firstRow,
					lastRow: range.rowEnd + 1 + headerCount,
				},
				rule.compareColumn,
			);
		case "empty":
			return `${cell}=""`;
		case "notEmpty":
			return `${cell}<>""`;
		case "beforeToday":
			return `AND(ISNUMBER(${cell}),${cell}<TODAY())`;
		case "contains": {
			const text = rule.value?.trim().replace(/[?*~]/g, "~$&");
			return text
				? `ISNUMBER(SEARCH("${text.replaceAll('"', '""')}",${cell}))`
				: null;
		}
		case "between":
			return typeof value === "number" && typeof until === "number"
				? `AND(ISNUMBER(${cell}),${cell}>=${Math.min(value, until)},${cell}<=${Math.max(value, until)})`
				: null;
		case "notEqual":
			return `AND(${cell}<>"",${cell}<>${quote(value)})`;
		case "equal":
			if (typeof value === "string") return `${cell}=${quote(value)}`;
	}
	return typeof value === "number"
		? `AND(ISNUMBER(${cell}),${cell}${COMPARE[rule.when]}${value})`
		: null;
}

function colorRulesXml(
	sheet: NormalizedSheet,
	styles: StyleTable,
	headerCount: number,
): string {
	return sheet.colorRules
		.map((rule, index) => {
			const range = parseWorkbookRange(rule.range);
			if (!range) return "";
			const first = `${columnName(range.columnStart)}${range.rowStart + 1 + headerCount}`;
			const last = `${columnName(range.columnEnd)}${range.rowEnd + 1 + headerCount}`;
			const formula = colorRuleFormula(rule, range, headerCount);
			return formula === null
				? ""
				: `<conditionalFormatting sqref="${first}:${last}"><cfRule type="expression" dxfId="${styles.lookFor(rule)}" priority="${index + 1}"><formula>${xmlEscape(formula)}</formula></cfRule></conditionalFormatting>`;
		})
		.join("");
}

function mergeCellsXml(
	sheet: NormalizedSheet,
	width: number,
	firstDataRow: number,
): string {
	const merges: string[] = [];
	const coveredThrough = new Int32Array(width).fill(-1);
	for (const [row, cells] of sheet.rows.entries()) {
		for (const [column, cell] of cells.entries()) {
			if (!cell || (!cell.exportRowSpan && !cell.exportColumnSpan)) continue;
			const lastRow = row + (cell.exportRowSpan ?? 1) - 1;
			const lastColumn = column + (cell.exportColumnSpan ?? 1) - 1;
			if (lastRow >= sheet.rows.length || lastColumn >= width) continue;
			// A merge can cross a previous merge without covering its anchor.
			if (
				coveredThrough
					.subarray(column, lastColumn + 1)
					.some((end) => end >= row)
			)
				continue;
			// Preserve covered cells with data or a formula, even without a cached
			// value. Formatting alone does not block a merge.
			let occupied = false;
			for (let r = row; r <= lastRow && !occupied; r++) {
				const covered = sheet.rows[r];
				const end = Math.min(lastColumn, (covered?.length ?? 0) - 1);
				for (let c = r === row ? column + 1 : column; c <= end; c++) {
					const other = covered?.[c];
					if (
						other &&
						(other.input ||
							(other.value != null && other.value !== "") ||
							other.link ||
							other.exportRowSpan ||
							other.exportColumnSpan)
					) {
						occupied = true;
						break;
					}
				}
			}
			if (occupied) continue;
			coveredThrough.fill(lastRow, column, lastColumn + 1);
			merges.push(
				`<mergeCell ref="${columnName(column)}${row + firstDataRow}:${columnName(lastColumn)}${lastRow + firstDataRow}"/>`,
			);
		}
	}
	return merges.length
		? `<mergeCells count="${merges.length}">${merges.join("")}</mergeCells>`
		: "";
}

export function worksheetXml(
	sheet: NormalizedSheet,
	styles: StyleTable,
	headerRows: ReadonlyMap<string, number>,
	hasDrawing: boolean,
	hasNotes: boolean,
) {
	const shiftFormula = (formula: string) =>
		shiftFormulaForHeader(formula, sheet.name, headerRows);
	const width = Math.max(
		sheet.columns.length,
		...sheet.rows.map((row) => row.length),
		1,
	);
	const rowsXml: string[] = [];
	const hyperlinks: string[] = [];
	const linkRelationships: Array<{
		id: string;
		type: string;
		target: string;
		mode: "External";
	}> = [];
	const headerCount = sheet.headers.length > 0 ? 1 : 0;
	if (headerCount) {
		const header = sheet.headers
			.map((label, index) =>
				label === null
					? ""
					: literalCellXml(`${columnName(index)}1`, ' s="1"', label),
			)
			.join("");
		rowsXml.push(`<row r="1">${header}</row>`);
	}
	const firstDataRow = 1 + headerCount;
	const autoFilter = autoFilterXml(sheet, firstDataRow, width);
	const filtered = filteredRows(sheet);
	const hiddenRows = new Set([...filtered, ...(sheet.hiddenRows ?? [])]);
	const rowCount = Math.max(
		sheet.rows.length,
		sheet.rowHeights?.length ?? 0,
		...(sheet.hiddenRows ?? []).map((row) => row + 1),
	);
	for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
		const row = sheet.rows[rowIndex] ?? [];
		const reference = firstDataRow + rowIndex;
		const cells = row
			.map((cell, columnIndex) => {
				const ref = `${columnName(columnIndex)}${reference}`;
				const target = workbookCellLink(cell);
				if (target) {
					const location = workbookLinkLocation(target);
					if (location) {
						const name = location.name
							? sheetName(location.name, "")
							: sheet.name;
						const offset = headerRows.get(name.toLowerCase());
						if (offset !== undefined) {
							const qualifier = location.name
								? `'${name.replaceAll("'", "''")}'!`
								: "";
							const address = `${qualifier}${location.letters}${location.row + 1 + offset}`;
							hyperlinks.push(
								`<hyperlink ref="${ref}" location="${xmlEscape(address)}"/>`,
							);
						}
					} else if (
						cell?.link !== undefined ||
						!isWorkbookLinkFormula(cell?.input ?? "")
					) {
						const id = `rId${linkRelationships.length + 2}`;
						linkRelationships.push({
							id,
							type: `${REL_NS}/hyperlink`,
							target,
							mode: "External",
						});
						hyperlinks.push(`<hyperlink ref="${ref}" r:id="${id}"/>`);
					}
				}
				const numberFormat = shownNumberFormat(cell);
				return cellXml(
					ref,
					styles.indexFor(
						cell && (cell.valueFormat || numberFormat === "duration")
							? { ...cell.format, numberFormat }
							: cell?.format,
					),
					cell ?? null,
					shiftFormula,
					choicesAt(sheet, rowIndex, columnIndex),
				);
			})
			.join("");
		const height = sheet.rowHeights?.[rowIndex];
		const size =
			height === undefined ? "" : ` ht="${(height * 3) / 4}" customHeight="1"`;
		const hidden = hiddenRows.has(rowIndex) ? ' hidden="1"' : "";
		if (cells.length || size || hidden)
			rowsXml.push(`<row r="${reference}"${size}${hidden}>${cells}</row>`);
	}

	const lastRow = firstDataRow + rowCount - 1;
	const dimension = `<dimension ref="A1:${columnName(width - 1)}${Math.max(lastRow, 1)}"/>`;

	const ySplit = sheet.frozenRows + headerCount;
	const xSplit = sheet.frozenColumns;
	const pane =
		ySplit > 0 || xSplit > 0
			? `<pane${xSplit > 0 ? ` xSplit="${xSplit}"` : ""}${
					ySplit > 0 ? ` ySplit="${ySplit}"` : ""
				} topLeftCell="${columnName(xSplit)}${ySplit + 1}" activePane="bottomRight" state="frozen"/>`
			: "";
	const cols =
		sheet.columns.length > 0
			? `<cols>${sheet.columns
					.map(
						(column, index) =>
							`<col min="${index + 1}" max="${index + 1}" width="${(
								column.width / 7
							).toFixed(
								2,
							)}" customWidth="1"${sheet.hiddenColumns?.includes(index) ? ' hidden="1"' : ""}/>`,
					)
					.join("")}</cols>`
			: "";
	const validations = sheet.choiceLists?.map(({ range, choices }) => {
		const start = `${columnName(range.columnStart)}${range.rowStart + firstDataRow}`;
		const end = `${columnName(range.columnEnd)}${range.rowEnd + firstDataRow}`;
		const ref = start === end ? start : `${start}:${end}`;
		return `<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${ref}"><formula1>${xmlEscape(`"${choices.join(",")}"`)}</formula1></dataValidation>`;
	});

	const xml =
		`<worksheet xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">` +
		(filtered.size ? '<sheetPr filterMode="1"/>' : "") +
		dimension +
		`<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>` +
		'<sheetFormatPr defaultRowHeight="15"/>' +
		cols +
		`<sheetData>${rowsXml.join("")}</sheetData>` +
		autoFilter +
		mergeCellsXml(sheet, width, firstDataRow) +
		colorRulesXml(sheet, styles, headerCount) +
		(validations?.length
			? `<dataValidations count="${validations.length}">${validations.join("")}</dataValidations>`
			: "") +
		(hyperlinks.length
			? `<hyperlinks>${hyperlinks.join("")}</hyperlinks>`
			: "") +
		(hasDrawing ? '<drawing r:id="rId1"/>' : "") +
		(hasNotes ? `<legacyDrawing r:id="${XLSX_NOTE_DRAWING_ID}"/>` : "") +
		"</worksheet>";
	return { xml, linkRelationships };
}
