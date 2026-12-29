import type {
	OsWorkbook,
	OsWorkbookPivot,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { buildOsWorkbookPivotRows } from "@tedix/api-contract/utils/os-workbook-pivot";

export function refreshPivotSheet(
	source: OsWorkbookSheet,
	pivot: OsWorkbookPivot,
	id = `pivot-${crypto.randomUUID()}`,
	name = "Pivot",
): OsWorkbookSheet | null {
	const workbook: OsWorkbook = {
		activeSheetId: source.id,
		sheets: [source],
	};
	const result = buildOsWorkbookPivotRows(workbook, pivot);
	if (!result) return null;
	return {
		id,
		name,
		columns: result.columns.map((label, index) => ({
			id: `pivot-${index}`,
			label,
			width: 120,
		})),
		rows: result.rows,
		frozenRows: 0,
		frozenColumns: 0,
		pivot,
	};
}
