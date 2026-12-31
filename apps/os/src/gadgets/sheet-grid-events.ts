import type { createSheetFormulaEditor } from "./sheet-formula-editor";
import type { SheetState } from "./sheet-state";
import { workbookCellLink } from "@tedix/api-contract/utils/workbook-links";
import { choicesAt } from "@tedix/api-contract/utils/sheet-choice-lists";
import type { MenusContext } from "./sheet-menu-context";
import type { createSheetMenuPopover } from "./sheet-menu-popover";

interface GridEventContext {
	state: Pick<
		SheetState,
		"editing" | "picking" | "selection" | "draft" | "destroyed"
	>;
	grid: HTMLElement;
	table: HTMLTableElement;
	tbody: HTMLElement;
	editor: Pick<
		ReturnType<typeof createSheetFormulaEditor>,
		| "pickTarget"
		| "placePick"
		| "commitCell"
		| "commitFormula"
		| "startEdit"
		| "clearPickMarks"
		| "commitInput"
	>;
	choose: (row: number, column: number, extend?: boolean) => void;
	selectRow: (row: number, extend?: boolean) => void;
	selectionChanged: () => void;
	openLink: (url: string) => void;
	openFilter: (button: HTMLButtonElement, column: number) => void;
	sheet: MenusContext["sheet"];
	editable: MenusContext["editable"];
	openMenu: ReturnType<typeof createSheetMenuPopover>["openMenu"];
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
	openLink,
	openFilter,
	sheet,
	editable,
	openMenu,
	follow,
	frame,
}: GridEventContext) {
	let dragging = false;
	let scrollQueued = false;

	function openChoices(button: HTMLElement, row: number, column: number) {
		if (!editable()) return;
		const id = sheet().id;
		const choices = choicesAt(sheet(), row, column);
		if (!choices) return;
		const box = button.getBoundingClientRect();
		openMenu(
			{ x: box.left, y: box.bottom + 4 },
			"List of choices",
			choices.map((choice) => ({
				label: choice,
				action: "choose-value",
				run: () => {
					if (editable() && sheet().id === id)
						editor.commitInput({ row, column }, choice);
				},
			})),
		);
	}

	grid.addEventListener(
		"keydown",
		(event) => {
			if (
				event.target !== table ||
				!event.altKey ||
				event.key !== "ArrowDown" ||
				!state.draft
			)
				return;
			const { row, column } = state.selection.focus;
			const button = table.querySelector<HTMLElement>(
				`td[data-row="${row}"][data-column="${column}"] .choice-btn`,
			);
			if (!button) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			openChoices(button, row, column);
		},
		true,
	);

	table.addEventListener("mousedown", (event) => {
		if ((event.target as Element).closest(".choice-btn")) {
			event.preventDefault();
			return;
		}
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
		// Focusing the grid can fire change after the active cell has moved.
		editor.commitFormula();
		event.preventDefault();
		const row = Number(td.dataset.row),
			column = Number(td.dataset.column);
		if (event.metaKey || event.ctrlKey) {
			const link = workbookCellLink(sheet().rows[row]?.[column]);
			if (link) {
				openLink(link);
				return;
			}
		}
		dragging = true;
		choose(row, column, event.shiftKey);
		table.focus({ preventScroll: true });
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
		const arrow = (event.target as Element).closest<HTMLElement>(".choice-btn");
		const td = arrow?.closest<HTMLElement>("td[data-row]");
		if (arrow && td && editable()) {
			const row = Number(td.dataset.row);
			const column = Number(td.dataset.column);
			editor.commitCell();
			editor.commitFormula();
			choose(row, column);
			table.focus({ preventScroll: true });
			const button = td.querySelector<HTMLElement>(".choice-btn");
			if (button) openChoices(button, row, column);
			return;
		}
		const button = (event.target as Element).closest<HTMLButtonElement>(
			".filter-btn",
		);
		if (button) openFilter(button, Number(button.dataset.column));
	});
	table.addEventListener("dblclick", (event) => {
		if ((event.target as Element).closest(".choice-btn")) return;
		if ((event.target as Element).closest("td[data-row]")) editor.startEdit();
	});
	tbody.addEventListener("click", (event) => {
		const head = (event.target as Element).closest<HTMLElement>(
			"th[data-head]",
		);
		if (!head) return;
		selectRow(Number(head.dataset.head), event.shiftKey);
		table.focus({ preventScroll: true });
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
