import type {
	OsSheetCell,
	OsWorkbookCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	formatWorkbookDuration,
	shownNumberFormat,
} from "./workbook-number-format";

export function sheetCsvCellValue(
	cell: OsWorkbookCell | null | undefined,
	numberFormat = shownNumberFormat,
	formatDuration = formatWorkbookDuration,
): OsSheetCell {
	const value = cell?.value ?? null;
	return typeof value === "number" && numberFormat(cell) === "duration"
		? formatDuration(value)
		: value;
}

export function sheetCsvRows(
	sheet: OsWorkbookSheet,
	hiddenRows?: ReadonlySet<number>,
	cellValue = sheetCsvCellValue,
): OsSheetCell[][] {
	const columns = sheet.columns
		.map((column, index) => ({ column, index }))
		.filter(
			({ index }) => !hiddenRows || !sheet.hiddenColumns?.includes(index),
		);
	return [
		columns.map(({ column }) => column.label),
		...sheet.rows.flatMap((row, rowIndex) =>
			hiddenRows?.has(rowIndex)
				? []
				: [columns.map(({ index }) => cellValue(row[index]))],
		),
	];
}

/** CSV quoting plus spreadsheet formula-injection protection; numeric negatives stay numeric. */
export function sheetCsvText(
	rows: readonly (readonly OsSheetCell[])[],
): string {
	return (
		rows
			.map((row) =>
				row
					.map((value) => {
						// 2.1 × 9 is stored as 18.900000000000002; 15 digits are exact.
						let text =
							value === null
								? ""
								: String(
										typeof value === "number" && Number.isFinite(value)
											? Number(value.toPrecision(15))
											: value,
									);
						if (
							typeof value === "string" &&
							/^[\s\p{Cc}]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(value)
						)
							text = `'${value}`;
						return /[",\r\n]/.test(text)
							? `"${text.replaceAll('"', '""')}"`
							: text;
					})
					.join(","),
			)
			.join("\r\n") + (rows.length ? "\r\n" : "")
	);
}
