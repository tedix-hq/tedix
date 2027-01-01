import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import {
	OS_SHEET_MAX_COLUMNS as MAX_COLUMNS,
	OS_SHEET_MAX_ROWS as MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	clampCoordinate,
	columnLabel,
	parseRangeLabel,
	selectedBounds,
} from "../lib/sheet-grid";
import { germanCopy } from "@/shared/os-copy-de";
import { COLUMN, ROW } from "./sheet-grid-metrics";
import type { SheetState } from "./sheet-state";

interface GridSelectionContext {
	state: Pick<
		SheetState,
		"draft" | "editing" | "tabBounds" | "selection" | "hiddenRows"
	>;
	grid: HTMLElement;
	table: HTMLTableElement;
	namebox: HTMLInputElement;
	sheet: () => OsWorkbookSheet;
	selectionChanged: (rebuildGrid?: boolean) => void;
	syncGrid: () => void;
	follow: () => void;
	reveal: () => void;
	note: (value: string, error?: boolean) => void;
}

export function createSheetGridSelection({
	state,
	grid,
	table,
	namebox,
	sheet,
	selectionChanged,
	syncGrid,
	follow,
	reveal,
	note,
}: GridSelectionContext) {
	let viewRows = 30;
	let viewColumns = 8;

	const bounds = () => state.tabBounds ?? selectedBounds(state.selection);
	function visibleIndex(
		index: number,
		hidden: Set<number>,
		limit: number,
		step: number,
	) {
		while (index >= 0 && index < limit && hidden.has(index)) index += step;
		return index >= 0 && index < limit ? index : undefined;
	}
	const dimensions = () => {
		const current = sheet();
		let rows = Math.max(viewRows, current.rows.length);
		let columns = Math.max(viewColumns, current.columns.length);
		for (const index of current.hiddenRows ?? [])
			rows = Math.max(rows, Math.min(MAX_ROWS, index + 2));
		for (const index of current.hiddenColumns ?? [])
			columns = Math.max(columns, Math.min(MAX_COLUMNS, index + 2));
		for (const { range } of current.choiceLists ?? []) {
			rows = Math.max(rows, range.rowEnd + 1);
			columns = Math.max(columns, range.columnEnd + 1);
		}
		return { rows, columns };
	};

	function clampSelection() {
		const d = dimensions();
		const columns = new Set(sheet().hiddenColumns);
		const visible = (point: typeof state.selection.focus, step = 1) => {
			const { row, column } = clampCoordinate(point, d.rows, d.columns);
			return {
				row:
					visibleIndex(row, state.hiddenRows, d.rows, step) ??
					visibleIndex(row, state.hiddenRows, d.rows, -step) ??
					row,
				column:
					visibleIndex(column, columns, d.columns, 1) ??
					visibleIndex(column, columns, d.columns, -1) ??
					column,
			};
		};
		if (state.tabBounds)
			state.tabBounds = {
				rowStart: Math.min(state.tabBounds.rowStart, d.rows - 1),
				rowEnd: Math.min(state.tabBounds.rowEnd, d.rows - 1),
				columnStart: Math.min(state.tabBounds.columnStart, d.columns - 1),
				columnEnd: Math.min(state.tabBounds.columnEnd, d.columns - 1),
			};
		const { anchor, focus } = state.selection;
		// A range ends on its last row in view, not on the row after it, which
		// may be a total.
		const ends = {
			anchor: visible(anchor, anchor.row > focus.row ? -1 : 1),
			focus: visible(focus, focus.row > anchor.row ? -1 : 1),
		};
		const crossed =
			(focus.row - anchor.row) * (ends.focus.row - ends.anchor.row) < 0;
		state.selection = crossed
			? { anchor: visible(anchor), focus: visible(focus) }
			: ends;
	}

	function selectAll() {
		const d = dimensions();
		// Keep the active cell independent of the full selection, as when tabbing within a range.
		state.tabBounds = {
			rowStart: 0,
			columnStart: 0,
			rowEnd: d.rows - 1,
			columnEnd: d.columns - 1,
		};
		state.selection = {
			anchor: state.selection.focus,
			focus: state.selection.focus,
		};
		selectionChanged();
	}

	function selectColumn(column: number, extend = false) {
		state.tabBounds = undefined;
		state.selection = {
			anchor: extend ? state.selection.anchor : { row: 0, column },
			focus: { row: dimensions().rows - 1, column },
		};
		selectionChanged();
	}

	function selectRow(row: number, extend = false) {
		state.tabBounds = undefined;
		state.selection = {
			anchor: extend ? state.selection.anchor : { row, column: 0 },
			focus: { row, column: dimensions().columns - 1 },
		};
		selectionChanged();
	}

	/** Let the grid cover the pane, and grow it when the pane does. */
	function measure() {
		const rows = Math.min(MAX_ROWS, Math.ceil(grid.clientHeight / ROW) + 2),
			columns = Math.min(MAX_COLUMNS, Math.ceil(grid.clientWidth / COLUMN) + 1);
		if (!state.editing && (rows > viewRows || columns > viewColumns)) {
			viewRows = Math.max(viewRows, rows);
			viewColumns = Math.max(viewColumns, columns);
			syncGrid();
		} else follow();
	}

	function choose(row: number, column: number, extend = false) {
		state.tabBounds = undefined;
		const focus = state.selection.focus;
		if (state.hiddenRows.has(row))
			row =
				visibleIndex(
					row,
					state.hiddenRows,
					MAX_ROWS,
					row >= focus.row ? 1 : -1,
				) ?? focus.row;
		const columns = new Set(sheet().hiddenColumns);
		if (columns.has(column))
			column =
				visibleIndex(
					column,
					columns,
					MAX_COLUMNS,
					column >= focus.column ? 1 : -1,
				) ?? focus.column;
		// Walking past the last row or column opens more of the sheet.
		const d = state.draft ? dimensions() : undefined,
			grow =
				!!d &&
				((row >= d.rows && row < MAX_ROWS) ||
					(column >= d.columns && column < MAX_COLUMNS));
		if (grow) {
			viewRows = Math.max(viewRows, Math.min(MAX_ROWS, row + 1));
			viewColumns = Math.max(viewColumns, Math.min(MAX_COLUMNS, column + 1));
		}
		state.selection = {
			anchor: extend ? state.selection.anchor : { row, column },
			focus: { row, column },
		};
		clampSelection();
		selectionChanged(grow);
	}

	function bindNamebox() {
		namebox.onkeydown = (event) => {
			if (event.key !== "Enter" || !state.draft) return;
			const d = dimensions();
			// Whole axes cover the grid just like a click on its header.
			const label = namebox.value
				.trim()
				.replace(
					/^([a-z]+):([a-z]+)$/i,
					(_, first, last) => `${first}1:${last}${d.rows}`,
				)
				.replace(/^(\d+):(\d+)$/, `A$1:${columnLabel(d.columns - 1)}$2`);
			const next = parseRangeLabel(label, MAX_ROWS, MAX_COLUMNS);
			if (!next) {
				note("Enter a cell or range such as A1, A1:C5, C:C or 3:3.", true);
				return;
			}
			const last = Math.max(next.anchor.row, next.focus.row),
				first = Math.min(next.anchor.row, next.focus.row);
			if (visibleIndex(first, state.hiddenRows, last + 1, 1) === undefined) {
				// The next row in view would take what was meant for this one.
				note(
					germanCopy(
						`Row ${last + 1} is hidden. Show all rows to go there.`,
						`Zeile ${last + 1} ist ausgeblendet. Zuerst alle Zeilen anzeigen.`,
					),
					true,
				);
				return;
			}
			state.tabBounds = undefined;
			state.selection = {
				anchor: clampCoordinate(next.anchor, MAX_ROWS, MAX_COLUMNS),
				focus: clampCoordinate(next.focus, MAX_ROWS, MAX_COLUMNS),
			};
			const { anchor, focus } = state.selection;
			const rows = Math.max(focus.row, anchor.row) + 1,
				columns = Math.max(focus.column, anchor.column) + 1;
			const grow = rows > d.rows || columns > d.columns;
			if (grow) {
				viewRows = Math.max(d.rows, rows);
				viewColumns = Math.max(d.columns, columns);
			}
			clampSelection();
			selectionChanged(grow);
			reveal();
			table.focus({ preventScroll: true });
		};
	}

	return {
		bounds,
		dimensions,
		clampSelection,
		selectAll,
		selectColumn,
		selectRow,
		measure,
		choose,
		bindNamebox,
	};
}
