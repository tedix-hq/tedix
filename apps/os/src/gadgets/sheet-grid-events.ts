import type { createSheetFormulaEditor } from "./sheet-formula-editor";
import type { SheetState } from "./sheet-state";

interface GridEventContext {
	state: Pick<
		SheetState,
		"editing" | "picking" | "selection" | "closeMenu" | "draft" | "destroyed"
	>;
	grid: HTMLElement;
	table: HTMLTableElement;
	tbody: HTMLElement;
	editor: Pick<
		ReturnType<typeof createSheetFormulaEditor>,
		"pickTarget" | "placePick" | "commitCell" | "startEdit" | "clearPickMarks"
	>;
	choose: (row: number, column: number, extend?: boolean) => void;
	selectRow: (row: number, extend?: boolean) => void;
	selectionChanged: () => void;
	openFilter: (button: HTMLButtonElement, column: number) => void;
	follow: () => void;
	frame: (run: () => void) => unknown;
}

export function bindSheetGridEvents({
	state,
	grid,
	table,
	tbody,
	editor,
	choose,
	selectRow,
	selectionChanged,
	openFilter,
	follow,
	frame,
}: GridEventContext) {
	let dragging = false;
	let scrollQueued = false;

	table.addEventListener("mousedown", (event) => {
		const td = (event.target as Element).closest<HTMLElement>("td[data-row]");
		if (!td || event.button !== 0 || event.target === state.editing) return;
		// Writing a formula: a click adds the cell to it instead of moving there.
		const target = editor.pickTarget();
		if (target) {
			event.preventDefault();
			const at = {
				row: Number(td.dataset.row),
				column: Number(td.dataset.column),
			};
			state.picking = {
				input: target.input,
				start: target.slot.start,
				end: target.slot.end,
				anchor: at,
			};
			editor.placePick(at);
			return;
		}
		editor.commitCell();
		event.preventDefault();
		dragging = true;
		choose(Number(td.dataset.row), Number(td.dataset.column), event.shiftKey);
		grid.focus();
	});
	table.addEventListener("mouseover", (event) => {
		if (state.picking) {
			const td = (event.target as Element).closest<HTMLElement>("td[data-row]");
			if (td)
				editor.placePick({
					row: Number(td.dataset.row),
					column: Number(td.dataset.column),
				});
			return;
		}
		if (!dragging) return;
		const td = (event.target as Element).closest<HTMLElement>("td[data-row]");
		if (!td) return;
		const row = Number(td.dataset.row),
			column = Number(td.dataset.column);
		if (
			row === state.selection.focus.row &&
			column === state.selection.focus.column
		)
			return;
		state.selection.focus = { row, column };
		selectionChanged();
	});
	table.addEventListener("click", (event) => {
		const button = (event.target as Element).closest<HTMLButtonElement>(
			".filter-btn",
		);
		if (button) openFilter(button, Number(button.dataset.column));
	});
	table.addEventListener("dblclick", (event) => {
		if ((event.target as Element).closest("td[data-row]")) editor.startEdit();
	});
	tbody.addEventListener("click", (event) => {
		const head = (event.target as Element).closest<HTMLElement>(
			"th[data-head]",
		);
		if (!head) return;
		selectRow(Number(head.dataset.head), event.shiftKey);
		grid.focus();
	});
	const mouseup = () => {
		dragging = false;
		// A picked range stays outlined only while it is being chosen.
		if (state.picking) {
			const input = state.picking.input;
			state.picking = undefined;
			editor.clearPickMarks();
			input.focus();
		}
	};
	document.addEventListener("mouseup", mouseup);
	grid.addEventListener(
		"scroll",
		() => {
			state.closeMenu?.();
			if (scrollQueued) return;
			scrollQueued = true;
			// One window update per frame, however many scroll events arrive.
			frame(() => {
				scrollQueued = false;
				if (state.draft && !state.destroyed) follow();
			});
		},
		{ passive: true },
	);
	return mouseup;
}
