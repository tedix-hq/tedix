import type {
	OsWorkbook,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	checkColumnDate,
	isDateColumnHeader,
} from "@tedix/api-contract/utils/workbook-dates";
import {
	shownNumberFormat,
	spreadsheetDate,
	spreadsheetSerial,
	workbookDateInputSerial,
} from "@tedix/api-contract/utils/workbook-number-format";
import { CELL_REFERENCE } from "@tedix/api-contract/utils/os-workbook-pivot";
import { sheetName } from "./workbook-references";

export function renameSheet(
	workbook: OsWorkbook,
	sheetId: string,
	name: string,
): OsWorkbook {
	const previous = workbook.sheets.find((sheet) => sheet.id === sheetId);
	const trimmed = name.trim().slice(0, 120);
	if (
		!previous ||
		!trimmed ||
		workbook.sheets.some(
			(sheet) =>
				sheet.id !== sheetId &&
				sheet.name.toLowerCase() === trimmed.toLowerCase(),
		)
	)
		return workbook;
	const prefix = `'${trimmed.replaceAll("'", "''")}'!`;
	return {
		...workbook,
		sheets: workbook.sheets.map((sheet) => ({
			...sheet,
			name: sheet.id === sheetId ? trimmed : sheet.name,
			rows: sheet.rows.map((row) =>
				row.map((cell) =>
					cell
						? {
								...cell,
								input: cell.input.startsWith("=")
									? cell.input.replace(
											CELL_REFERENCE,
											(whole, literal, qualifier) =>
												!literal &&
												qualifier &&
												sheetName(qualifier).toLowerCase() ===
													previous.name.toLowerCase()
													? prefix + whole.slice(qualifier.length)
													: whole,
										)
									: cell.input,
							}
						: null,
				),
			),
		})),
	};
}

type SheetCopyOptions = {
	advanceDates: boolean;
	clearColumns: ReadonlySet<string>;
	keepFirstRow: boolean;
};

function dateNextWeek(sheet: OsWorkbookSheet, row: number, column: number) {
	const cell = sheet.rows[row]?.[column];
	if (!cell?.input.trim() || isDateColumnHeader(sheet, row, column)) return;
	const format = shownNumberFormat(cell);
	const dateFormat =
		format === "date" || format === "datetime" ? format : undefined;
	const date = checkColumnDate(sheet, row, column, cell);
	const raw = cell.input.startsWith("=") ? cell.value : cell.input;
	const isoSerial =
		typeof raw === "string" && format !== "text"
			? workbookDateInputSerial(raw, { numberFormat: "date" })
			: undefined;
	const serial =
		dateFormat && typeof cell.value === "number"
			? cell.value
			: date?.kind === "valid"
				? date.serial
				: isoSerial;
	if (serial === undefined || Math.floor(serial) === 60) return;
	const next = spreadsheetDate(serial);
	next.setUTCDate(next.getUTCDate() + 7);
	const year = next.getUTCFullYear();
	if (!(year >= 1 && year <= 9999)) return;
	if (dateFormat) {
		const value = spreadsheetSerial(next);
		return {
			input: String(value),
			value,
			format: { ...cell.format, numberFormat: dateFormat },
		};
	}
	const input = next.toISOString().slice(0, 10);
	return { input, value: input };
}

export function sheetHasDates(sheet: OsWorkbookSheet): boolean {
	return (
		!sheet.pivot &&
		sheet.columns.some(
			(column, index) =>
				column.dateValidation ||
				sheet.rows.some((_, row) => dateNextWeek(sheet, row, index)),
		)
	);
}

function copyCell(
	sheet: OsWorkbookSheet,
	row: number,
	column: number,
	cell: OsWorkbookCell,
	options: SheetCopyOptions,
): OsWorkbookCell {
	if (
		(row === 0 && options.keepFirstRow) ||
		sheet.filter?.row === row ||
		isDateColumnHeader(sheet, row, column)
	)
		return cell;

	if (options.clearColumns.has(sheet.columns[column]?.id ?? "")) {
		const { source, formulaLink, valueFormat, link, ...empty } = cell;
		return { ...empty, input: "", value: null };
	}
	const next = options.advanceDates && dateNextWeek(sheet, row, column);
	if (!next) return cell;
	// Use the displayed date as a value so a later copy advances from this week.
	const { formulaLink, valueFormat, ...literal } = cell;
	return { ...literal, ...next };
}
export function duplicateSheet(
	workbook: OsWorkbook,
	sheetId: string,
	id = `sheet-${crypto.randomUUID()}`,
	options?: SheetCopyOptions,
): OsWorkbook {
	const sheet = workbook.sheets.find((item) => item.id === sheetId);
	if (
		!sheet ||
		workbook.sheets.length >= 32 ||
		workbook.sheets.some((item) => item.id === id)
	)
		return workbook;
	let name = `${sheet.name.slice(0, 108)} copy`,
		suffix = 2;
	while (
		workbook.sheets.some(
			(item) => item.name.toLowerCase() === name.toLowerCase(),
		)
	)
		name = `${sheet.name.slice(0, 108)} copy ${suffix++}`;
	const copy = structuredClone(sheet);
	copy.id = id;
	copy.name = name;
	if (options && (options.advanceDates || options.clearColumns.size))
		copy.rows = copy.rows.map((line, row) =>
			line.map((cell, column) =>
				cell ? copyCell(sheet, row, column, cell, options) : cell,
			),
		);
	return {
		...workbook,
		activeSheetId: id,
		sheets: workbook.sheets.flatMap((item) =>
			item.id === sheetId ? [item, copy] : [item],
		),
	};
}
export function moveSheet(
	workbook: OsWorkbook,
	from: number,
	to: number,
): OsWorkbook {
	if (
		from === to ||
		to < 0 ||
		to >= workbook.sheets.length ||
		!workbook.sheets[from]
	)
		return workbook;
	const sheets = [...workbook.sheets];
	const [moved] = sheets.splice(from, 1);
	sheets.splice(to, 0, moved!);
	return { ...workbook, sheets };
}
export function deleteSheet(workbook: OsWorkbook, sheetId: string): OsWorkbook {
	const sheet = workbook.sheets.find((item) => item.id === sheetId);
	const visible = workbook.sheets.find(
		(item) => item.id !== sheetId && !item.hidden,
	);
	if (!sheet || !visible) return workbook;
	const sheets = workbook.sheets
		.filter((item) => item.id !== sheetId)
		.map((owner) => {
			const { pivot: _pivot, ...withoutPivot } = owner;
			return {
				...(owner.pivot?.sourceSheetId === sheetId ? withoutPivot : owner),
				rows: owner.rows.map((row) =>
					row.map((cell) =>
						cell?.input.startsWith("=")
							? {
									...cell,
									input: cell.input.replace(
										CELL_REFERENCE,
										(whole, literal, prefix) =>
											!literal &&
											prefix &&
											sheetName(prefix).toLowerCase() ===
												sheet.name.toLowerCase()
												? "#REF!"
												: whole,
									),
								}
							: cell,
					),
				),
			};
		});
	return {
		...workbook,
		sheets,
		activeSheetId:
			workbook.activeSheetId === sheetId ? visible.id : workbook.activeSheetId,
	};
}
