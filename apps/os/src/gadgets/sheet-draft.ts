import type {
	OsWorkbookCellFormat,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { choicesAt } from "@tedix/api-contract/utils/sheet-choice-lists";
import {
	activeWorkbookSheet,
	literalCellValue,
} from "@tedix/api-contract/utils/workbook-literals";
import { columnLabel } from "../lib/sheet-grid";
import { COLUMN } from "./sheet-grid-metrics";
import type { SheetState } from "./sheet-state";

export function blankColumn(index: number) {
	return {
		id: "column-" + crypto.randomUUID(),
		label: columnLabel(index),
		gridLabel: true,
		width: COLUMN,
	};
}

export function pad(target: OsWorkbookSheet, row: number, column: number) {
	while (target.columns.length <= column)
		target.columns.push(blankColumn(target.columns.length));
	while (target.rows.length <= row)
		target.rows.push(target.columns.map(() => null));
	for (const line of target.rows)
		while (line.length < target.columns.length) line.push(null);
}

export function createSheetDraft(
	state: Pick<SheetState, "draft">,
	ensure: (row: number, column: number) => void,
) {
	const sheet = () => activeWorkbookSheet(state.draft!.workbook);

	function put(
		row: number,
		column: number,
		input: string,
		format?: OsWorkbookCellFormat,
	) {
		const target = sheet();
		if (target.rows[row]?.[column] === undefined || !target.columns[column])
			ensure(row, column);
		const cells = target.rows[row]!;
		const previous = cells[column],
			value = input.slice(0, 8192),
			kept = format ?? previous?.format;
		cells[column] = {
			...previous,
			input: value,
			// A formula keeps its last result until the new one arrives.
			value:
				kept?.numberFormat === "text" ||
				choicesAt(target, row, column)?.includes(value)
					? value
					: value.startsWith("=")
						? (previous?.value ?? null)
						: literalCellValue({ input: value, value: null, format: kept }),
			...(kept ? { format: kept } : {}),
		};
		if (!value) delete cells[column].source;
	}

	return { sheet, put };
}
