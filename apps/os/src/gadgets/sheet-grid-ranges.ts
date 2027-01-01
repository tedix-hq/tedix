import type {
	OsWorkbook,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import type { Bounds } from "../lib/sheet-grid";
import { dragFill } from "../lib/workbook-sort-fill";
import { HEAD, INDEX } from "./sheet-grid-metrics";
import type { SheetState } from "./sheet-state";

interface GridRangeContext {
	state: Pick<
		SheetState,
		| "draft"
		| "selection"
		| "tabBounds"
		| "editing"
		| "slots"
		| "headCells"
		| "hiddenRows"
	>;
	grid: HTMLElement;
	table: HTMLTableElement;
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	dimensions: () => { rows: number; columns: number };
	editable: () => boolean;
	selectionChanged: () => void;
	rangeWorkbook: (change: (workbook: OsWorkbook) => OsWorkbook) => void;
	cellAt: (row: number, column: number) => Element | undefined;
	rowEls: ReadonlyMap<number, HTMLTableRowElement>;
}

export function createSheetGridRanges({
	state,
	grid,
	table,
	sheet,
	bounds,
	dimensions,
	editable,
	selectionChanged,
	rangeWorkbook,
	cellAt,
	rowEls,
}: GridRangeContext) {
	let shownBounds: Bounds | undefined;
	let shownWhole = "";
	let activeCell: Element | undefined;

	const touchTarget = 44;
	let touchSelection = false;
	let touchPointer: number | undefined;
	const selectionHandles = (["start", "end"] as const).map((edge) => {
		const start = edge === "start";
		const handle = document.createElement("span");
		handle.className = "selection-handle";
		handle.dataset.corner = edge;
		handle.hidden = true;
		handle.setAttribute("aria-hidden", "true");
		grid.append(handle);

		handle.onpointerdown = (event) => {
			if (event.pointerType !== "touch" || touchPointer !== undefined) return;
			const b = bounds();
			const row = start ? b.rowStart : b.rowEnd;
			const column = start ? b.columnStart : b.columnEnd;
			const cell = cellAt(row, column)?.getBoundingClientRect();
			if (!cell) return;

			event.preventDefault();
			touchPointer = event.pointerId;
			handle.setPointerCapture(event.pointerId);
			const anchor = {
				row: start ? b.rowEnd : b.rowStart,
				column: start ? b.columnEnd : b.columnStart,
			};
			// Track the point just inside the cell corner, even if the finger
			// lands off-center within the larger hit area.
			const dx = (start ? cell.left + 1 : cell.right - 1) - event.clientX;
			const dy = (start ? cell.top + 1 : cell.bottom - 1) - event.clientY;
			let last = { row, column };
			handle.onpointermove = (move) => {
				if (move.pointerId !== touchPointer) return;
				const td = cellUnderPoint(move.clientX + dx, move.clientY + dy);
				if (!td || state.editing) return;
				const focus = {
					row: Number(td.dataset.row),
					column: Number(td.dataset.column),
				};
				if (focus.row === last.row && focus.column === last.column) return;
				last = focus;
				state.tabBounds = undefined;
				state.selection = { anchor, focus };
				selectionChanged();
			};
		};
		handle.onlostpointercapture = () => {
			touchPointer = undefined;
			handle.onpointermove = null;
		};
		handle.oncontextmenu = (event) => event.preventDefault();
		return handle;
	});

	function cellUnderPoint(x: number, y: number) {
		return document
			.elementsFromPoint(x, y)
			.find((element) => !element.classList.contains("selection-handle"))
			?.closest<HTMLElement>("td[data-row]");
	}

	// Use the last pointer type so phones with a mouse still get mouse controls.
	grid.addEventListener("pointerover", (event) => {
		if (event.pointerType === "touch") {
			touchSelection = true;
			grid.classList.add("touch-selection");
		} else if (touchSelection && touchPointer === undefined) {
			touchSelection = false;
			grid.classList.remove("touch-selection");
			paintTouchHandles();
		}
	});

	function paintTouchHandles() {
		if (!touchSelection || !state.draft || state.editing) {
			for (const handle of selectionHandles) handle.hidden = true;
			return;
		}
		const b = bounds();
		const d = dimensions();
		const view = grid.getBoundingClientRect();
		for (const [index, handle] of selectionHandles.entries()) {
			const start = index === 0;
			const cell = cellAt(
				start ? b.rowStart : b.rowEnd,
				start ? b.columnStart : b.columnEnd,
			);
			const box = cell?.getBoundingClientRect();
			const wholeAxis =
				(b.rowStart === 0 && b.rowEnd === d.rows - 1) ||
				(b.columnStart === 0 && b.columnEnd === d.columns - 1);
			if (!box || wholeAxis) {
				handle.hidden = true;
				continue;
			}
			const x = (start ? box.left : box.right) - view.left;
			const y = (start ? box.top : box.bottom) - view.top;
			const inside = start ? 1 : -1;
			handle.hidden =
				x < INDEX ||
				x > grid.clientWidth ||
				y < HEAD ||
				y > grid.clientHeight ||
				cellUnderPoint(view.left + x + inside, view.top + y + inside) !== cell;
			if (handle.hidden) continue;
			const left = Math.max(
				INDEX,
				Math.min(x - touchTarget / 2, grid.clientWidth - touchTarget),
			);
			const top = Math.max(
				HEAD,
				Math.min(y - touchTarget / 2, grid.clientHeight - touchTarget),
			);
			handle.style.left = `${grid.scrollLeft + left}px`;
			handle.style.top = `${grid.scrollTop + top}px`;
			handle.style.setProperty("--dot-x", `${x - left}px`);
			handle.style.setProperty("--dot-y", `${y - top}px`);
		}
	}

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
			rangeWorkbook((w) =>
				dragFill(w, sheet().id, start, range, state.hiddenRows),
			);
		};
	};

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
		paintActiveCell(true);
		// The fill handle sits on the selection's bottom-right cell.
		const corner =
			editable() && !state.editing ? cellAt(b.rowEnd, b.columnEnd) : undefined;
		if (corner) {
			if (fillGrip.parentElement !== corner) corner.append(fillGrip);
		} else fillGrip.remove();
		shownBounds = { ...b };
		shownWhole = whole;
		paintTouchHandles();
	}

	function paintActiveCell(force = false) {
		const next = cellAt(
			state.selection.focus.row,
			state.selection.focus.column,
		);
		const changed = next !== activeCell;
		if (changed) {
			activeCell?.classList.remove("active");
			activeCell = next;
		}
		if (changed || force) next?.classList.add("active");
		if (next) {
			if (table.getAttribute("aria-activedescendant") !== next.id)
				table.setAttribute("aria-activedescendant", next.id);
		} else table.removeAttribute("aria-activedescendant");
	}

	function resetSelection() {
		table.removeAttribute("aria-activedescendant");
		shownBounds = activeCell = undefined;
		shownWhole = "";
		for (const handle of selectionHandles) handle.hidden = true;
	}

	return {
		markRow,
		paintSelection,
		paintTouchHandles,
		paintActiveCell,
		resetSelection,
	};
}

/**
 * The range a fill-handle drag covers: the selection grown up, down, left
 * or right, whichever way the pointer went further.
 */
function fillTarget(start: Bounds, to: { row: number; column: number }) {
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
