import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { isRecord } from "./is-record";

export type ProjectedSheetRow = Record<
	string,
	string | number | boolean | null
>;

/** Extract header-keyed rows from a Tedix Sheet Output (`columns`/`rows` or named workbook tab). */
export function projectWorkbookSheetRows(
	content: OsOutputContent | Record<string, unknown> | null | undefined,
	sheetTitle?: string,
): ProjectedSheetRow[] {
	return projectWorkbookSheetTable(content, sheetTitle).rows;
}

/** The headers remain available even when there are no data rows. */
export function projectWorkbookSheetTable(
	content: OsOutputContent | Record<string, unknown> | null | undefined,
	sheetTitle?: string,
): { columns: string[]; rows: ProjectedSheetRow[] } {
	if (!content || !isRecord(content) || content.kind !== "sheet")
		return { columns: [], rows: [] };

	const wb = isRecord(content.workbook) ? content.workbook : null;
	const wbSheets = Array.isArray(wb?.sheets) ? wb.sheets : [];
	if (sheetTitle && wbSheets.length > 0) {
		const matched = wbSheets.find(
			(s) =>
				isRecord(s) &&
				typeof s.name === "string" &&
				s.name.trim().toLowerCase() === sheetTitle.trim().toLowerCase(),
		);
		if (isRecord(matched) && Array.isArray(matched.rows)) {
			const cols = Array.isArray(matched.columns) ? matched.columns : [];
			const colHeaders = cols.map((c, idx) =>
				isRecord(c) && typeof c.label === "string" && c.label.trim()
					? c.label.trim()
					: `col_${idx + 1}`,
			);
			return extractWorkbookGridRows(matched.rows, colHeaders);
		}
	}

	if (Array.isArray(content.columns) && Array.isArray(content.rows)) {
		const headers = content.columns.map((c, i) =>
			String(c ?? `col_${i + 1}`).trim(),
		);
		const out: ProjectedSheetRow[] = [];
		for (const rawRow of content.rows) {
			if (!Array.isArray(rawRow)) continue;
			const row: ProjectedSheetRow = {};
			let nonEmpty = false;
			headers.forEach((h, idx) => {
				const v = rawRow[idx] ?? null;
				if (v !== null && v !== "") nonEmpty = true;
				row[h] =
					typeof v === "number" || typeof v === "boolean" || v === null
						? v
						: String(v);
			});
			if (nonEmpty) out.push(row);
		}
		return { columns: headers, rows: out };
	}

	if (
		wbSheets.length > 0 &&
		isRecord(wbSheets[0]) &&
		Array.isArray(wbSheets[0].rows)
	) {
		const cols = Array.isArray(wbSheets[0].columns) ? wbSheets[0].columns : [];
		const colHeaders = cols.map((c, idx) =>
			isRecord(c) && typeof c.label === "string" && c.label.trim()
				? c.label.trim()
				: `col_${idx + 1}`,
		);
		return extractWorkbookGridRows(wbSheets[0].rows, colHeaders);
	}
	return { columns: [], rows: [] };
}

function extractWorkbookGridRows(
	gridRows: readonly unknown[],
	colHeaders: readonly string[],
): { columns: string[]; rows: ProjectedSheetRow[] } {
	const firstRow = Array.isArray(gridRows[0]) ? gridRows[0] : [];
	const useFirstRowAsHeader =
		colHeaders.length === 0 ||
		colHeaders.every((h) => /^([A-Z]+|col_\d+)$/.test(h));
	const headers = useFirstRowAsHeader
		? firstRow.map((cell, idx) => {
				const raw = isRecord(cell) ? cell.value : cell;
				const text = raw == null ? "" : String(raw).trim();
				return text || `col_${idx + 1}`;
			})
		: [...colHeaders];
	const startIdx = useFirstRowAsHeader ? 1 : 0;
	const out: ProjectedSheetRow[] = [];
	for (let r = startIdx; r < gridRows.length; r++) {
		const cells = Array.isArray(gridRows[r]) ? (gridRows[r] as unknown[]) : [];
		const row: ProjectedSheetRow = {};
		let nonEmpty = false;
		headers.forEach((header, idx) => {
			const cell = cells[idx];
			const val = isRecord(cell)
				? (cell.value ?? cell.input ?? null)
				: (cell ?? null);
			if (val !== null && val !== "") nonEmpty = true;
			row[header] =
				typeof val === "number" || typeof val === "boolean" || val === null
					? val
					: String(val);
		});
		if (nonEmpty) out.push(row);
	}
	return { columns: headers, rows: out };
}
