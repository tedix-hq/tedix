import { workbookColumnHeaders } from "@tedix/api-contract/utils/workbook-column-labels";
import { filterEnd } from "@tedix/api-contract/utils/workbook-filter";
import {
	formatWorkbookNumber,
	type WorkbookNumberContext,
} from "@tedix/api-contract/utils/workbook-number-format";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";

export interface MyFilterRows {
	/** Rows the person's own filter leaves out. */
	hidden: Set<number>;
	/** Rows it looked at: the ones no other rule already hides. */
	total: number;
}

/** The first row is a heading when no column has a name and it is all text. */
function hasHeadingRow(sheet: OsWorkbookSheet): boolean {
	if (workbookColumnHeaders(sheet.columns).length) return false;
	const filled = (sheet.rows[0] ?? []).filter(
		(cell) => cell && cell.value != null && cell.value !== "",
	);
	return (
		filled.length > 0 &&
		filled.every(
			(cell) => typeof cell?.value === "string" && !cell.input.startsWith("="),
		)
	);
}

/**
 * The rows a person's own text filter hides, in this window only. It reads the
 * same way as the filter box on the read view: a row stays when any shown
 * column contains the text. Frozen rows, a heading row and the shared
 * filter's heading row stay, and rows below a shared filter's table are not judged.
 */
export function myFilterRows(
	sheet: OsWorkbookSheet,
	query: string,
	context: WorkbookNumberContext,
	alreadyHidden: ReadonlySet<number>,
): MyFilterRows {
	const hidden = new Set<number>();
	const text = query.trim().toLocaleLowerCase();
	if (!text) return { hidden, total: 0 };
	const { filter } = sheet;
	const first = filter
		? filter.row + 1
		: Math.max(sheet.frozenRows, hasHeadingRow(sheet) ? 1 : 0);
	const last = filter
		? filterEnd(sheet.rows.length, filter)
		: sheet.rows.length - 1;
	const skipped = new Set(sheet.hiddenColumns);
	let total = 0;
	for (let row = first; row <= last; row++) {
		if (alreadyHidden.has(row)) continue;
		total++;
		const found = (sheet.rows[row] ?? []).some(
			(cell, column) =>
				!skipped.has(column) &&
				formatWorkbookNumber(cell ?? null, context)
					.toLocaleLowerCase()
					.includes(text),
		);
		if (!found) hidden.add(row);
	}
	return { hidden, total };
}
