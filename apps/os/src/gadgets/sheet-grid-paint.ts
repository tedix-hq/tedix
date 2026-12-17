import type {
	OsWorkbook,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import {
	cellLabel,
	columnLabel,
	filterColumns,
	isErrorValue,
	type Bounds,
} from "../lib/sheet-grid";
import { resizeColumn } from "../lib/workbook-rows-columns";
import { dragFill } from "../lib/workbook-sort-fill";
import type { SheetState } from "./sheet-client";

/** Grid metrics in CSS pixels. */
export const ROW = 24,
	HEAD = 22,
	INDEX = 40,
	COLUMN = 100;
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
	let headerShown = "";
	let windowShown = "";
	let cols: HTMLTableColElement[] = [];
	// A wide sheet draws its frozen columns plus [colFrom, colTo), the
	// columns near the viewport. `slots` maps a drawn column to its place
	// in a row; `rowSlots` counts the cells of a row, spacers included.
	let colFrom = 0;
	let colTo = 0;
	let rowSlots = 0;
	let gaps: { slot: number; width: number }[] = [];
	let shownBounds: Bounds | undefined;
	let shownWhole = "";
	let activeCell: Element | undefined;
	const rowHeight = (s: OsWorkbookSheet, row: number) =>
		s.rowHeights?.[row] ?? ROW;
	// Rows the active sheet's filter hides, recomputed when the sheet changes.

	/** A row's height on screen: none while its filter hides it. */
	const shownHeight = (s: OsWorkbookSheet, row: number) =>
		state.hiddenRows.has(row) ? 0 : rowHeight(s, row);
	const columnWidth = (s: OsWorkbookSheet, column: number) =>
		s.columns[column]?.width ?? COLUMN;
	const columnLeft = (s: OsWorkbookSheet, column: number) => {
		let left = INDEX;
		for (let i = 0; i < column; i++) left += columnWidth(s, i);
		return left;
	};

	const fillGrip = document.createElement("span");
	fillGrip.className = "fill-grip";
	fillGrip.setAttribute("aria-hidden", "true");
	fillGrip.title = "Drag to fill";
	fillGrip.onpointerdown = (event) => {
		if (!editable() || !state.draft) return;
		event.preventDefault();
		event.stopPropagation();
		const start = bounds();
		let target: { row: number; column: number } | undefined;
		const marked: Element[] = [];
		fillGrip.setPointerCapture?.(event.pointerId);
		fillGrip.onpointermove = (move) => {
			const td = document
				.elementFromPoint(move.clientX, move.clientY)
				?.closest<HTMLElement>("td[data-row]");
			if (!td) return;
			target = {
				row: Number(td.dataset.row),
				column: Number(td.dataset.column),
			};
			for (const cell of marked.splice(0)) cell.classList.remove("fill-target");
			const range = fillTarget(start, target);
			for (let row = range.rowStart; row <= range.rowEnd; row++)
				for (let col = range.columnStart; col <= range.columnEnd; col++) {
					const inside =
						row >= start.rowStart &&
						row <= start.rowEnd &&
						col >= start.columnStart &&
						col <= start.columnEnd;
					const cell = inside ? undefined : cellAt(row, col);
					if (cell) {
						cell.classList.add("fill-preview");
						marked.push(cell);
					}
				}
		};
		fillGrip.onpointerup = fillGrip.onpointercancel = (end) => {
			fillGrip.onpointermove =
				fillGrip.onpointerup =
				fillGrip.onpointercancel =
					null;
			for (const cell of marked.splice(0))
				cell.classList.remove("fill-preview");
			if (end.type !== "pointerup" || !target) return;
			const range = fillTarget(start, target);
			if (
				range.rowStart === start.rowStart &&
				range.rowEnd === start.rowEnd &&
				range.columnStart === start.columnStart &&
				range.columnEnd === start.columnEnd
			)
				return;
			state.tabBounds = undefined;
			state.selection = {
				anchor: { row: range.rowStart, column: range.columnStart },
				focus: { row: range.rowEnd, column: range.columnEnd },
			};
			rangeWorkbook((w) => dragFill(w, sheet().id, start, range));
		};
	};
	/**
	 * The range a fill-handle drag covers: the selection grown up, down, left
	 * or right, whichever way the pointer went further.
	 */
	function fillTarget(
		start: ReturnType<typeof bounds>,
		to: { row: number; column: number },
	) {
		// Whichever axis the pointer went further outside the selection on.
		const vertical =
				to.row > start.rowEnd
					? to.row - start.rowEnd
					: to.row < start.rowStart
						? start.rowStart - to.row
						: 0,
			horizontal =
				to.column > start.columnEnd
					? to.column - start.columnEnd
					: to.column < start.columnStart
						? start.columnStart - to.column
						: 0;
		if (!vertical && !horizontal) return start;
		return vertical >= horizontal
			? {
					...start,
					rowStart: Math.min(start.rowStart, to.row),
					rowEnd: Math.max(start.rowEnd, to.row),
				}
			: {
					...start,
					columnStart: Math.min(start.columnStart, to.column),
					columnEnd: Math.max(start.columnEnd, to.column),
				};
	}
	/**
	 * Fit columns to what their cells show, each in its own font: the column
	 * double-clicked, or every selected whole column when it is one of them.
	 * The heading does not count; a filter heading leaves room for its button.
	 */
	function fitColumn(col: number) {
		if (!editable() || !state.draft) return;
		const s = sheet(),
			b = bounds(),
			whole = b.rowStart === 0 && b.rowEnd >= dimensions().rows - 1;
		const columns =
			whole && col >= b.columnStart && col <= b.columnEnd
				? Array.from(
						{ length: b.columnEnd - b.columnStart + 1 },
						(_, i) => b.columnStart + i,
					)
				: [col];
		let probe: CanvasRenderingContext2D | null = null;
		try {
			probe = document.createElement("canvas").getContext("2d");
		} catch {
			// No canvas: estimate from the number of characters.
		}
		const family = getComputedStyle(grid).fontFamily || "sans-serif";
		const measure = (text: string, font: string, size: number) => {
			if (!probe) return text.length * size * 0.55;
			probe.font = `${font} ${size}px ${family}`;
			return probe.measureText(text).width;
		};
		const sizes = columns.map((column) => {
			let widest = 0;
			for (const [row, line] of s.rows.entries()) {
				const cell = line?.[column];
				if (!cell) continue;
				const shown = formatWorkbookNumber(cell, state.draft!.workbook);
				if (!shown) continue;
				const f = cell.format;
				const weight = f?.bold ? 700 : isErrorValue(cell.value) ? 550 : 400;
				const font = `${f?.italic ? "italic " : ""}${weight}`;
				const lines = f?.wrap ? shown.split("\n") : [shown];
				for (const text of lines)
					widest = Math.max(widest, measure(text, font, f?.fontSize ?? 13));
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
	const cellAt = (row: number, column: number) => {
		const slot = state.slots.get(column);
		return slot === undefined ? undefined : rowEls.get(row)?.children[slot];
	};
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
			const width = columnWidth(s, col);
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
		if (from === colFrom && to === colTo) return updateWindow();
		syncHeader();
		updateWindow(true);
		paintSelection(true);
	}
	function resetGrid() {
		colgroup.replaceChildren();
		thead.replaceChildren();
		tbody.replaceChildren();
		rowEls.clear();
		headerShown = windowShown = shownWhole = "";
		shownBounds = activeCell = undefined;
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
			s.columns.map((item) => [item.label, item.width]),
		]);
		if (shape === headerShown) return;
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
			grid.focus();
		};
		tr.append(corner);
		colFrom = from;
		colTo = to;
		const frozen = Math.min(s.frozenColumns, d.columns);
		/** One empty column as wide as the undrawn columns it stands for. */
		const gap = (start: number, end: number) => {
			let width = 0;
			for (let col = start; col < end; col++) width += columnWidth(s, col);
			if (width <= 0) return;
			const item = document.createElement("col");
			item.style.width = width + "px";
			colgroup.append(item);
			const th = document.createElement("th");
			th.className = "gap";
			th.setAttribute("aria-hidden", "true");
			tr.append(th);
			gaps.push({ slot: tr.children.length - 1, width });
		};
		for (let col = 0; col < d.columns; col++) {
			if (col === frozen) gap(frozen, from);
			if (col >= frozen && col < from) continue;
			if (col >= to) break;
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
			th.scope = "col";
			if (col < s.frozenColumns) {
				th.style.left = columnLeft(s, col) + "px";
				th.style.zIndex = "7";
			}
			th.title = "Select column";
			th.onclick = (event) => {
				selectColumn(col, event.shiftKey);
				grid.focus();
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
				const x = event.clientX,
					width = columnWidth(s, col),
					size = (to: PointerEvent) =>
						Math.round(Math.max(36, Math.min(640, width + to.clientX - x)));
				handle.setPointerCapture?.(event.pointerId);
				handle.classList.add("on");
				// The column follows the pointer; the sheet changes once, on release.
				handle.onpointermove = (move) => {
					item.style.width = size(move) + "px";
				};
				handle.onpointerup = handle.onpointercancel = (finish) => {
					handle.onpointermove =
						handle.onpointerup =
						handle.onpointercancel =
							null;
					handle.classList.remove("on");
					const next = finish.type === "pointerup" ? size(finish) : width;
					if (next === width) item.style.width = width + "px";
					else
						workbook((w) => {
							ensure(0, col);
							return resizeColumn(w, sheet().id, col, next);
						});
				};
			};
			th.append(handle);
			tr.append(th);
			state.headCells[col] = th;
		}
		gap(Math.max(to, frozen), d.columns);
		rowSlots = tr.children.length - 1;
		thead.append(tr);
	}
	function makeRow(row: number) {
		const tr = document.createElement("tr");
		tr.setAttribute("aria-rowindex", String(row + 1));
		const index = document.createElement("th");
		index.className = "index";
		index.scope = "row";
		index.dataset.head = String(row);
		index.textContent = String(row + 1);
		tr.append(index);
		const cells: HTMLTableCellElement[] = [];
		for (const [col, slot] of state.slots) {
			const td = document.createElement("td");
			cells[slot] = td;
			td.dataset.row = String(row);
			td.dataset.column = String(col);
			td.setAttribute("role", "gridcell");
			td.setAttribute("aria-label", cellLabel({ row, column: col }));
			td.setAttribute("aria-selected", "false");
			td.append(document.createElement("output"));
		}
		for (const { slot } of gaps) {
			const td = document.createElement("td");
			td.className = "gap";
			td.setAttribute("aria-hidden", "true");
			cells[slot] = td;
		}
		for (let slot = 1; slot <= rowSlots; slot++) tr.append(cells[slot]!);
		return tr;
	}
	/** Bring one row's values, formats and frozen position up to date. */
	function paintRow(tr: HTMLTableRowElement, row: number) {
		const s = sheet(),
			line = s.rows[row],
			height = shownHeight(s, row),
			top = row < s.frozenRows ? HEAD + offsets[row]! : -1;
		tr.hidden = height === 0;
		if (tr.style.height !== height + "px") {
			tr.style.height = height + "px";
			tr.style.setProperty("--h", height - 1 + "px");
		}
		const here = state.lit.get(s.id);
		const index = tr.firstElementChild as HTMLElement;
		index.style.top = top < 0 ? "" : top + "px";
		index.style.zIndex = top < 0 ? "" : "5";
		for (const [col, slot] of state.slots) {
			const td = tr.children[slot] as HTMLTableCellElement,
				output = td.firstElementChild as HTMLElement,
				cell = line?.[col] ?? null,
				f = cell?.format,
				shown = formatWorkbookNumber(cell, state.draft!.workbook),
				left = col < s.frozenColumns ? columnLeft(s, col) : -1;
			if (output.textContent !== shown) output.textContent = shown;
			// Numbers line up on the right unless the cell says otherwise.
			const align =
				f?.horizontalAlign ?? (typeof cell?.value === "number" ? "right" : "");
			const look =
				(f?.bold ? "font-weight:bold;" : "") +
				(f?.italic ? "font-style:italic;" : "") +
				(f?.underline || f?.strike
					? `text-decoration:${f.underline ? "underline " : ""}${f.strike ? "line-through" : ""};`
					: "") +
				(f?.fontSize ? `font-size:${f.fontSize}px;` : "") +
				(align ? `text-align:${align};` : "") +
				(top >= 0 || left >= 0
					? `position:sticky;${top >= 0 ? `top:${top}px;` : ""}${left >= 0 ? `left:${left}px;` : ""}z-index:${top >= 0 && left >= 0 ? 4 : 2};`
					: "");
			const key =
				look + "|" + (f?.textColor ?? "") + "|" + (f?.fillColor ?? "");
			if (td.dataset.look !== key) {
				td.dataset.look = key;
				td.style.cssText = look;
				if (f?.textColor) td.style.color = f.textColor;
				if (f?.fillColor) td.style.backgroundColor = f.fillColor;
			}
			td.classList.toggle("wrap", !!f?.wrap);
			td.classList.toggle("error", isErrorValue(cell?.value));
			td.classList.toggle("find-hit", state.findHits.has(row + ":" + col));
			td.classList.toggle(
				"find-current",
				state.findCurrent === row + ":" + col,
			);
			if (here || td.classList.contains("landed"))
				td.classList.toggle("landed", !!here?.has(row + ":" + col));
			// The filter header carries a button per column for its filter menu.
			const header =
				s.filter?.row === row && filterColumns(s, s.filter).includes(col);
			let button = td.querySelector<HTMLButtonElement>(":scope > .filter-btn");
			if (header && !button) {
				button = document.createElement("button");
				button.type = "button";
				button.className = "filter-btn";
				button.textContent = "▾";
				button.onmousedown = (event) => event.stopPropagation();
				td.append(button);
			} else if (!header && button) button.remove();
			if (button) {
				const active = !!s.filter?.criteria[String(col)]?.length;
				button.dataset.column = String(col);
				button.toggleAttribute("data-active", active);
				button.setAttribute(
					"aria-label",
					`${active ? "Change filter on column" : "Filter column"} ${columnLabel(col)}`,
				);
			}
		}
	}
	function markRow(
		tr: HTMLTableRowElement,
		row: number,
		b: Bounds,
		from: number,
		to: number,
		whole: boolean,
	) {
		const inRow = row >= b.rowStart && row <= b.rowEnd,
			head = tr.firstElementChild!;
		head.classList.toggle("sel", inRow);
		head.classList.toggle("all", inRow && whole);
		for (const [col, slot] of state.slots) {
			if (col < from || col > to) continue;
			const td = tr.children[slot]!;
			const selected = inRow && col >= b.columnStart && col <= b.columnEnd;
			if (td.classList.contains("selected") !== selected) {
				td.classList.toggle("selected", selected);
				td.setAttribute("aria-selected", String(selected));
			}
		}
	}
	/** Show the selection by switching classes; nothing is rebuilt. */
	function paintSelection(everything = false) {
		if (!state.draft) return;
		const b = bounds(),
			d = dimensions(),
			wholeRows = b.columnStart === 0 && b.columnEnd >= d.columns - 1,
			wholeColumns = b.rowStart === 0 && b.rowEnd >= d.rows - 1,
			whole = `${wholeRows}${wholeColumns}`,
			old = everything || whole !== shownWhole ? undefined : shownBounds;
		const rowFrom = old ? Math.min(old.rowStart, b.rowStart) : 0,
			rowTo = old ? Math.max(old.rowEnd, b.rowEnd) : d.rows,
			from = old ? Math.min(old.columnStart, b.columnStart) : 0,
			to = old ? Math.max(old.columnEnd, b.columnEnd) : d.columns - 1;
		for (const [row, tr] of rowEls)
			if (row >= rowFrom && row <= rowTo)
				markRow(tr, row, b, from, to, wholeRows);
		for (let col = from; col <= to; col++) {
			const th = state.headCells[col];
			if (!th) continue;
			const inColumn = col >= b.columnStart && col <= b.columnEnd;
			th.classList.toggle("sel", inColumn);
			th.classList.toggle("all", inColumn && wholeColumns);
		}
		const next = cellAt(
			state.selection.focus.row,
			state.selection.focus.column,
		);
		if (next !== activeCell) {
			activeCell?.classList.remove("active");
			activeCell = next;
		}
		next?.classList.add("active");
		// The fill handle sits on the selection's bottom-right cell.
		const corner =
			editable() && !state.editing ? cellAt(b.rowEnd, b.columnEnd) : undefined;
		if (corner) {
			if (fillGrip.parentElement !== corner) corner.append(fillGrip);
		} else fillGrip.remove();
		shownBounds = { ...b };
		shownWhole = whole;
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
		const fresh = shape !== windowShown;
		windowShown = shape;
		if (fresh) {
			const wanted: number[] = [];
			for (let row = 0; row < Math.min(s.frozenRows, d.rows); row++)
				wanted.push(row);
			for (let row = start; row < end; row++) wanted.push(row);
			// The row being typed in stays, however far the view scrolls.
			if (pinned >= 0 && !wanted.includes(pinned)) {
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
					tr = makeRow(row);
					rowEls.set(row, tr);
				}
				if (tr === cursor) cursor = cursor.nextSibling;
				else tbody.insertBefore(tr, cursor);
				gap(offsets[row]! - offsets[last + 1]!, tr);
				if (made) {
					if (!repaint) paintRow(tr, row);
					markRow(tr, row, b, 0, d.columns - 1, whole);
				}
				last = row;
			}
			gap(offsets[d.rows]! - offsets[last + 1]!, null);
			const active = cellAt(
				state.selection.focus.row,
				state.selection.focus.column,
			);
			if (active !== activeCell) {
				activeCell?.classList.remove("active");
				activeCell = active;
				active?.classList.add("active");
			}
		}
		if (repaint) for (const [row, tr] of rowEls) paintRow(tr, row);
	}
	const paintWindow = () => updateWindow(true);
	/** Work out where each row starts, for the sheet's current row heights. */
	function layoutRows(s: OsWorkbookSheet, rows: number) {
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
				width = columnWidth(s, point.column),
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
