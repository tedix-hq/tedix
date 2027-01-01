import {
	sheetCsvRows,
	sheetCsvText,
} from "@tedix/api-contract/utils/sheet-csv";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsSheetCell } from "@tedix/api-contract/schemas/os-output-workbook";
import { invisibleRows } from "@tedix/api-contract/utils/workbook-filter";
import { refreshWorkbookDisplayCaches } from "@tedix/api-contract/utils/workbook-formulas";
import { createZip } from "./ooxml/zip";

/** Formula-injection-safe CSV (CRLF rows), shared by every CSV export. */
export function encodeCsv(rows: OsSheetCell[][]): Uint8Array {
	return new TextEncoder().encode(sheetCsvText(rows));
}

export async function buildOsSheetCsv(
	content: Extract<OsOutputContent, { kind: "sheet" }>,
	sheetId?: string,
): Promise<{
	bytes: Uint8Array;
	extension: "csv" | "zip";
	contentType: string;
}> {
	const sheets = refreshWorkbookDisplayCaches(content.workbook)
		.sheets.filter(
			(sheet) => !sheet.hidden && (!sheetId || sheet.id === sheetId),
		)
		.map((sheet) => ({
			id: sheet.id,
			name: sheet.name,
			rows: sheetCsvRows(sheet, invisibleRows(sheet)),
		}));
	if (sheets.length === 1)
		return {
			bytes: encodeCsv(sheets[0]!.rows),
			extension: "csv",
			contentType: "text/csv; charset=utf-8",
		};
	// Prefix the ordinal so duplicate names and sanitized names never collide.
	const bytes = await createZip(
		sheets.map((sheet, index) => ({
			name: `${index + 1}-${sheet.name.replace(/[^\p{L}\p{N} _-]/gu, "_").slice(0, 100) || "Sheet"}.csv`,
			data: encodeCsv(sheet.rows),
		})),
	);
	return { bytes, extension: "zip", contentType: "application/zip" };
}
