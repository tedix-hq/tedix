import { sheetFontFamily } from "../lib/sheet-cell-appearance";
import type {
	OsWorkbook,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { cellFormats } from "@tedix/api-contract/utils/workbook-color-rules";
import { isErrorValue } from "@tedix/api-contract/utils/workbook-filter";
import { columnLabel, filterColumns, type Bounds } from "../lib/sheet-grid";
import { resizeColumn } from "../lib/workbook-rows-columns";
import { editSheetVisibility } from "@tedix/api-contract/utils/workbook-visibility";
import { createSheetGridCells, paintFilterButton } from "./sheet-grid-cells";
import {
	COLUMN,
	HEAD,
	INDEX,
	ROW,
	columnLeft,
	columnWidth,
	shownColumnWidth,
} from "./sheet-grid-metrics";
import { createSheetGridRanges } from "./sheet-grid-ranges";
import type { SheetState } from "./sheet-state";

/** Sheets wider than this draw only the columns near the viewport. */
const COLUMN_WINDOW_MIN = 64,
	COLUMN_WINDOW_MARGIN = 12;

/** Narrowest and widest a column can be fitted to its contents. */
const FIT_MIN = 36;
const FIT_MAX = 640;

interface GridPaintContext {
	state: SheetState;
	grid: HTMLElement;
	table: HTMLTableElement;
	colgroup: HTMLElement;
	thead: HTMLElement;
	tbody: HTMLElement;
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	dimensions: () => { rows: number; columns: number };
	selectAll: () => void;
	selectColumn: (column: number, extend?: boolean) => void;
	selectionChanged: () => void;
	editable: () => boolean;
	ensure: (row: number, column: number) => void;
	workbook: (change: (workbook: OsWorkbook) => OsWorkbook) => void;
	rangeWorkbook: (change: (workbook: OsWorkbook) => OsWorkbook) => void;
}

export function createSheetGridPaint(ctx: GridPaintContext) {
	const {
		state,
		grid,
		table,
		colgroup,
		thead,
		tbody,
		sheet,
		bounds,
		dimensions,
		selectAll,
		selectColumn,
	} = ctx;
	// Read sync callbacks when invoked; they are created after this module.
	const editable = () => ctx.editable(),
		ensure: GridPaintContext["ensure"] = (row, column) =>
			ctx.ensure(row, column),
		workbook: GridPaintContext["workbook"] = (change) => ctx.workbook(change),
		rangeWorkbook: GridPaintContext["rangeWorkbook"] = (change) =>
			ctx.rangeWorkbook(change);

	// ---- Grid drawing ---------------------------------------------------------
	//
	// The table keeps its header and column list between draws. Scrolling adds
	// and removes whole rows at the edges of the visible window; moving the
	// selection only switches classes on the cells already there.

	const rowEls = new Map<number, HTMLTableRowElement>();
	let offsets: number[] = [0];
	let rowMarkers = new Map<number, { start: number; end: number }[]>();
	let headerShown = "";
	let windowShown = "";
	let cols: HTMLTableColElement[] = [];
	// A wide sheet draws its frozen columns plus [colFrom, colTo), the
	// columns near the viewport. `slots` maps a drawn column to its place
	// in a row; `rowSlots` counts the cells of a row, spacers included.
	let colFrom = 0;
	let colTo = 0;
	let rowSlots = 0;
	let gaps: number[] = [];
	const rowHeight = (s: OsWorkbookSheet, row: number) =>
		s.rowHeights?.[row] ?? ROW;

	/** A row's height on screen: none while its filter hides it. */
	const shownHeight = (s: OsWorkbookSheet, row: number) =>
		state.hiddenRows.has(row) ? 0 : rowHeight(s, row);

	function visibilityMarkers(
		hidden: readonly number[] | undefined,
		total: number,
		invisible = new Set(hidden),
	) {
		const markers = new Map<number, { start: number; end: number }[]>();
		if (!hidden?.length) return markers;
		const indices = new Set(hidden);
		let at = 0;
		while (at < total) {
			if (!invisible.has(at)) {
				at++;
				continue;
			}
			const before = at - 1;
			let start: number | undefined;
			let end = at;
			while (at < total && invisible.has(at)) {
				if (indices.has(at)) {
					start ??= at;
					end = at;
				}
				at++;
			}
			if (start === undefined) continue;
			const anchor = at < total ? at : before;
			const ranges = markers.get(anchor) ?? [];
			ranges.push({ start, end });
			markers.set(anchor, ranges);
		}
		return markers;
	}

	function addMarkers(
		header: Element,
		axis: "row" | "column",
		ranges: { start: number; end: number }[] | undefined,
	) {
		for (const { start, end } of ranges ?? []) {
			const label =
				axis === "row" ? (index: number) => String(index + 1) : columnLabel;
			const button = document.createElement("button");
			button.type = "button";
			button.className = "visibility-marker";
			button.dataset.visibilityAxis = axis;
			button.textContent = "↔";
			button.title = `Show ${axis}${start === end ? ` ${label(start)}` : `s ${label(start)}–${label(end)}`}`;
			button.setAttribute("aria-label", button.title);
			button.onpointerdown = button.onmousedown = (event) =>
				event.stopPropagation();
			button.onclick = (event) => {
				event.stopPropagation();
				if (!editable()) return;
				workbook((w) =>
					editSheetVisibility(w, {
						axis,
						sheetId: sheet().id,
						hidden: false,
						start,
						end,
					}),
				);
				table.focus({ preventScroll: true });
			};
			header.append(button);
		}
	}

	const cellAt = (row: number, column: number) => {
		const slot = state.slots.get(column);
		return slot === undefined ? undefined : rowEls.get(row)?.children[slot];
	};

	const { makeRow, paintRow } = createSheetGridCells(state);
	const {
		markRow,
		paintSelection,
		paintTouchHandles,
		paintActiveCell,
		resetSelection,
	} = createSheetGridRanges({
		state,
		grid,
		table,
		sheet,
		bounds,
		dimensions,
		editable,
		selectionChanged: ctx.selectionChanged,
		rangeWorkbook,
		cellAt,
		rowEls,
	});

	/** The whole-column selection containing this handle, or just its column. */
	function resizeRange(col: number): [number, number] {
		const b = bounds();
		if (
			b.rowStart === 0 &&
			b.rowEnd >= dimensions().rows - 1 &&
			col >= b.columnStart &&
			col <= b.columnEnd
		)
			return [b.columnStart, b.columnEnd];
		return [col, col];
	}

	/**
	 * Fit columns to what their cells show, each in its own font.
	 * The heading and rows a filter hides do not count; a filter heading
	 * leaves room for its button.
	 */
	function fitColumn(col: number) {
		if (!editable() || !state.draft) return;
		const s = sheet();
		const [start, end] = resizeRange(col);
		const columns = Array.from(
			{ length: end - start + 1 },
			(_, i) => start + i,
		);
		let probe: CanvasRenderingContext2D | null = null;
		try {
			probe = document.createElement("canvas").getContext("2d");
		} catch {
			// No canvas: estimate from the number of characters.
		}
		const family = getComputedStyle(grid).fontFamily || "sans-serif";
		const measure = (
			text: string,
			font: string,
			size: number,
			name: string | undefined,
		) => {
			if (!probe) return text.length * size * 0.55;
			probe.font = `${font} ${size}px ${sheetFontFamily(name) ?? family}`;
			return probe.measureText(text).width;
		};
		const sizes = columns.map((column) => {
			let widest = 0;
			for (const [row, line] of s.rows.entries()) {
				if (state.hiddenRows.has(row)) continue;
				const cell = line?.[column];
				if (!cell) continue;
				const shown = formatWorkbookNumber(
					cell,
					state.numberContext,
					Boolean(s.pivot),
				);
				if (!shown) continue;
				const f = cell.format;
				const weight = f?.bold ? 700 : isErrorValue(cell.value) ? 550 : 400;
				const font = `${f?.italic ? "italic " : ""}${weight}`;
				const lines = f?.wrap ? shown.split("\n") : [shown];
				for (const text of lines)
					widest = Math.max(
						widest,
						measure(text, font, f?.fontSize ?? 13, f?.fontFamily),
					);
			}
			if (!widest) return { column, width: COLUMN };
			const room =
				s.filter && filterColumns(s, s.filter).includes(column) ? 22 : 0;
			const width = Math.ceil(
				Math.max(FIT_MIN, Math.min(FIT_MAX, widest + 10 + 8 + room)),
			);
			return { column, width };
		});
		if (sizes.every(({ column, width }) => width === columnWidth(s, column)))
			return;
		workbook((w) => {
			ensure(0, Math.max(...columns));
			return sizes.reduce(
				(next, { column, width }) =>
					resizeColumn(next, sheet().id, column, width),
				w,
			);
		});
	}
	/**
	 * The columns to draw besides the frozen ones. A sheet of up to
	 * COLUMN_WINDOW_MIN columns draws them all. A wider one draws those in
	 * view plus a margin, and keeps that window until the view leaves it.
	 */
	function columnWindow(s: OsWorkbookSheet, columns: number): [number, number] {
		const frozen = Math.min(s.frozenColumns, columns);
		if (columns <= COLUMN_WINDOW_MIN) return [frozen, columns];
		if (state.editing && colTo > colFrom)
			return [colFrom, Math.min(colTo, columns)];
		const left = grid.scrollLeft,
			right = left + (grid.clientWidth || 700);
		let x = INDEX,
			first = columns - 1,
			last = columns - 1,
			found = false;
		for (let col = 0; col < columns; col++) {
			const width = shownColumnWidth(s, col);
			if (!width) continue;
			if (!found && x + width > left) {
				first = col;
				found = true;
			}
			if (x >= right) {
				last = col;
				break;
			}
			x += width;
		}
		first = Math.max(frozen, first);
		last = Math.max(first, last);
		if (colTo > colFrom && first >= colFrom && last < colTo && colTo <= columns)
			return [colFrom, colTo];
		return [
			Math.max(frozen, first - COLUMN_WINDOW_MARGIN),
			Math.min(columns, last + 1 + COLUMN_WINDOW_MARGIN),
		];
	}
	/** After a scroll: redraw the columns if the view left them, then the rows. */
	function follow() {
		if (!state.draft) return;
		const [from, to] = columnWindow(sheet(), dimensions().columns);
		if (from === colFrom && to === colTo) {
			updateWindow();
			paintTouchHandles();
			return;
		}
		syncHeader();
		updateWindow(true);
		paintSelection(true);
	}
	function resetGrid() {
		colgroup.replaceChildren();
		thead.replaceChildren();
		tbody.replaceChildren();
		rowEls.clear();
		headerShown = windowShown = "";
		resetSelection();
		state.headCells = [];
		cols = [];
		state.slots = new Map();
		gaps = [];
		rowSlots = 0;
	}
	/** Rebuild the header and column list, only when their shape changed. */
	function syncHeader() {
		const s = sheet(),
			d = dimensions();
		const [from, to] = columnWindow(s, d.columns);
		const shape = JSON.stringify([
			s.id,
			d.columns,
			s.frozenRows,
			s.frozenColumns,
			from,
			to,
			s.columns.map((item) => [item.label, item.width, item.dateValidation]),
			s.hiddenColumns,
			editable(),
		]);
		if (shape === headerShown) {
			for (const column of state.slots.keys()) {
				const cell = state.headCells[column];
				if (cell) paintFilterButton(cell, s, -1, column);
			}
			return;
		}
		// Cells carry their frozen position, so a new shape starts the rows afresh.
		resetGrid();
		headerShown = shape;
		table.setAttribute("aria-colcount", String(d.columns));
		const first = document.createElement("col");
		first.style.width = INDEX + "px";
		colgroup.append(first);
		const tr = document.createElement("tr"),
			corner = document.createElement("th");
		corner.className = "index";
		corner.title = "Select everything";
		corner.onclick = () => {
			selectAll();
			table.focus({ preventScroll: true });
		};
		tr.append(corner);
		colFrom = from;
		colTo = to;
		const frozen = Math.min(s.frozenColumns, d.columns);
		const markers = visibilityMarkers(s.hiddenColumns, d.columns);
		if (editable()) addMarkers(corner, "column", markers.get(-1));
		/** One empty column as wide as the undrawn columns it stands for. */
		const gap = (start: number, end: number) => {
			let width = 0;
			for (let col = start; col < end; col++) width += shownColumnWidth(s, col);
			if (width <= 0) return;
			const item = document.createElement("col");
			item.style.width = width + "px";
			colgroup.append(item);
			const th = document.createElement("th");
			th.className = "gap";
			th.setAttribute("aria-hidden", "true");
			tr.append(th);
			gaps.push(tr.children.length - 1);
		};
		for (let col = 0; col < d.columns; col++) {
			if (col === frozen) gap(frozen, from);
			if (col >= frozen && col < from) continue;
			if (col >= to) break;
			if (!shownColumnWidth(s, col)) continue;
			state.slots.set(col, tr.children.length);
			const item = document.createElement("col");
			item.style.width = columnWidth(s, col) + "px";
			colgroup.append(item);
			cols.push(item);
			const th = document.createElement("th");
			// "A" alone when the column has no name of its own; "A · Amount" otherwise.
			const letter = columnLabel(col);
			const name = s.columns[col]?.label ?? letter;
			th.textContent = name === letter ? letter : letter + " · " + name;
			const dates = s.columns[col]?.dateValidation;
			if (dates) th.textContent += " · Dates";
			th.scope = "col";
			if (col < s.frozenColumns) {
				th.style.left = columnLeft(s, col) + "px";
				th.style.zIndex = "7";
			}
			th.title =
				dates === "afterHeader"
					? "Date column (row 1 is a header)"
					: dates
						? "Date column"
						: "Select column";
			th.onclick = (event) => {
				if ((event.target as Element).closest(".filter-btn")) return;
				selectColumn(col, event.shiftKey);
				table.focus({ preventScroll: true });
			};
			const handle = document.createElement("span");
			handle.className = "resize";
			handle.setAttribute("aria-label", "Resize column " + letter);
			handle.onclick = (event) => event.stopPropagation();
			handle.ondblclick = (event) => {
				event.stopPropagation();
				fitColumn(col);
			};
			handle.onpointerdown = (event) => {
				if (!editable()) return;
				event.stopPropagation();
				event.preventDefault();
				const [start, end] = resizeRange(col);
				const preview: { item: HTMLTableColElement; width: number }[] = [];
				for (const [column, slot] of state.slots) {
					if (column >= start && column <= end)
						preview.push({
							item: colgroup.children[slot] as HTMLTableColElement,
							width: columnWidth(s, column),
						});
				}
				const x = event.clientX;
				const width = columnWidth(s, col);
				const size = (to: PointerEvent) =>
					Math.round(Math.max(36, Math.min(640, width + to.clientX - x)));
				handle.setPointerCapture?.(event.pointerId);
				handle.classList.add("on");
				// Preview the visible columns and save the full range once on release.
				handle.onpointermove = (move) => {
					const next = size(move);
					for (const column of preview) column.item.style.width = next + "px";
				};
				handle.onpointerup = handle.onpointercancel = (finish) => {
					handle.onpointermove =
						handle.onpointerup =
						handle.onpointercancel =
							null;
					handle.classList.remove("on");
					const next = size(finish);
					if (finish.type === "pointercancel" || next === width) {
						for (const column of preview)
							column.item.style.width = column.width + "px";
						return;
					}
					workbook((w) => {
						ensure(0, end);
						return resizeColumn(w, s.id, start, next, end);
					});
				};
			};
			th.append(handle);
			paintFilterButton(th, s, -1, col);
			if (editable()) addMarkers(th, "column", markers.get(col));
			tr.append(th);
			state.headCells[col] = th;
		}
		gap(Math.max(to, frozen), d.columns);
		rowSlots = tr.children.length - 1;
		thead.append(tr);
	}
	/**
	 * Keep exactly the rows near the viewport in the table. Rows already there
	 * are reused; `repaint` also refreshes what they show.
	 */
	function updateWindow(repaint = false) {
		if (!state.draft) return;
		const s = sheet(),
			d = dimensions();
		const view = grid.clientHeight || 420,
			scroll = Math.max(0, grid.scrollTop - HEAD);
		let low = 0,
			high = d.rows - 1;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (offsets[middle + 1]! < scroll) low = middle + 1;
			else high = middle;
		}
		const start = Math.max(Math.min(s.frozenRows, d.rows), low - 4);
		let end = start;
		while (end < d.rows && offsets[end]! < scroll + view + 120) end++;
		end = Math.min(d.rows, Math.max(end, start + 20));
		const pinned = state.editing ? state.selection.focus.row : -1,
			shape = `${start}:${end}:${pinned}:${d.rows}:${d.columns}`;
		if (shape === windowShown && !repaint) return;
		const formatOf = cellFormats(s);
		const fresh = shape !== windowShown;
		windowShown = shape;
		if (fresh) {
			const wanted: number[] = [];
			for (let row = 0; row < Math.min(s.frozenRows, d.rows); row++)
				if (!state.hiddenRows.has(row)) wanted.push(row);
			for (let row = start; row < end; row++)
				if (!state.hiddenRows.has(row)) wanted.push(row);
			// The row being typed in stays, however far the view scrolls.
			if (
				pinned >= 0 &&
				!state.hiddenRows.has(pinned) &&
				!wanted.includes(pinned)
			) {
				wanted.push(pinned);
				wanted.sort((a, b) => a - b);
			}
			const keep = new Set(wanted);
			for (const [row, tr] of rowEls)
				if (!keep.has(row)) {
					tr.remove();
					rowEls.delete(row);
				}
			tbody
				.querySelectorAll("tr[aria-hidden]")
				.forEach((spacer) => spacer.remove());
			const b = bounds(),
				whole = b.columnStart === 0 && b.columnEnd >= d.columns - 1;
			let cursor = tbody.firstChild,
				last = -1;
			const gap = (height: number, before: ChildNode | null) => {
				if (height <= 0) return;
				const row = document.createElement("tr"),
					td = document.createElement("td");
				td.colSpan = rowSlots + 1;
				td.style.height = height + "px";
				td.style.border = "0";
				row.setAttribute("aria-hidden", "true");
				row.append(td);
				tbody.insertBefore(row, before);
			};
			for (const row of wanted) {
				let tr = rowEls.get(row);
				const made = !tr;
				if (!tr) {
					tr = makeRow(row, gaps, rowSlots);
					rowEls.set(row, tr);
				}
				if (tr === cursor) cursor = cursor.nextSibling;
				else tbody.insertBefore(tr, cursor);
				gap(offsets[row]! - offsets[last + 1]!, tr);
				if (made) {
					if (!repaint) paintVisibleRow(tr, row, formatOf);
					markRow(tr, row, b, 0, d.columns - 1, whole);
				}
				last = row;
			}
			gap(offsets[d.rows]! - offsets[last + 1]!, null);
		}
		if (repaint)
			for (const [row, tr] of rowEls) paintVisibleRow(tr, row, formatOf);
		if (fresh) paintActiveCell();
	}
	function paintVisibleRow(
		tr: HTMLTableRowElement,
		row: number,
		formatOf: ReturnType<typeof cellFormats>,
	) {
		const s = sheet();
		const top = row < s.frozenRows ? HEAD + offsets[row]! : -1;
		paintRow(tr, s, row, shownHeight(s, row), top, formatOf);
		const head = tr.firstElementChild!;
		head
			.querySelectorAll(".visibility-marker")
			.forEach((button) => button.remove());
		if (editable()) addMarkers(head, "row", rowMarkers.get(row));
	}
	const paintWindow = () => updateWindow(true);
	/** Work out where each row starts, for the sheet's current row heights. */
	function layoutRows(s: OsWorkbookSheet, rows: number) {
		windowShown = "";
		rowMarkers = visibilityMarkers(s.hiddenRows, rows, state.hiddenRows);
		const corner = thead.querySelector("th.index");
		corner
			?.querySelectorAll('[data-visibility-axis="row"]')
			.forEach((button) => button.remove());
		if (corner && editable()) addMarkers(corner, "row", rowMarkers.get(-1));
		offsets = [0];
		for (let row = 0; row < rows; row++)
			offsets.push(offsets[row]! + shownHeight(s, row));
	}
	const rowOffsets = () => offsets;
	/** Scroll just enough to bring the active cell into view. */
	function reveal(point = state.selection.focus) {
		const s = sheet();
		if (point.row >= s.frozenRows) {
			const frozen = offsets[Math.min(s.frozenRows, offsets.length - 1)] ?? 0,
				top = offsets[point.row] ?? 0,
				height = shownHeight(s, point.row),
				view = (grid.clientHeight || 420) - HEAD;
			if (top - frozen < grid.scrollTop) grid.scrollTop = top - frozen;
			else if (top + height > grid.scrollTop + view)
				grid.scrollTop = top + height - view;
		}
		if (point.column >= s.frozenColumns) {
			const frozen = columnLeft(s, s.frozenColumns),
				left = columnLeft(s, point.column),
				width = shownColumnWidth(s, point.column),
				view = grid.clientWidth || 700;
			if (left - frozen < grid.scrollLeft) grid.scrollLeft = left - frozen;
			else if (left + width > grid.scrollLeft + view)
				grid.scrollLeft = left + width - view;
		}
		follow();
	}
	return {
		rowEls,
		rowHeight,
		columnWidth,
		cellAt,
		follow,
		resetGrid,
		syncHeader,
		paintSelection,
		updateWindow,
		paintWindow,
		layoutRows,
		rowOffsets,
		reveal,
	};
}
