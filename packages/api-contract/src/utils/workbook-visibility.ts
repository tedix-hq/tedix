import type {
	OsSheetVisibilityEdit,
	OsWorkbook,
} from "../schemas/os-output-workbook";

/** Visibility is stored on the sheet, independently of its cells and filter. */
export function editSheetVisibility(
	workbook: OsWorkbook,
	edit: OsSheetVisibilityEdit,
): OsWorkbook {
	const target = workbook.sheets.find((sheet) => sheet.id === edit.sheetId);
	if (!target) return workbook;
	const next = { ...target };
	let activeSheetId = workbook.activeSheetId;
	if (edit.axis === "sheet") {
		if (edit.hidden) {
			if (target.hidden) return workbook;
			const other = workbook.sheets.find(
				(sheet) => sheet.id !== target.id && !sheet.hidden,
			);
			if (!other) return workbook;
			next.hidden = "hidden";
			if (activeSheetId === target.id) activeSheetId = other.id;
		} else {
			if (!target.hidden) return workbook;
			delete next.hidden;
		}
	} else {
		if (edit.end < edit.start) return workbook;
		const field = edit.axis === "row" ? "hiddenRows" : "hiddenColumns";
		const indices = new Set(next[field]);
		for (let index = edit.start; index <= edit.end; index++) {
			if (edit.hidden) indices.add(index);
			else indices.delete(index);
		}
		if (indices.size)
			next[field] = [...indices].sort((left, right) => left - right);
		else delete next[field];
	}
	return {
		...workbook,
		activeSheetId,
		sheets: workbook.sheets.map((sheet) => (sheet === target ? next : sheet)),
	};
}
