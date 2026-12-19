import { bindSheetClipboard } from "./sheet-menu-clipboard";
import type { MenusContext } from "./sheet-menu-context";
import {
	createSheetMenuDefinitions,
	renderSheetShortcuts,
} from "./sheet-menu-definitions";
import { createSheetMenuPopover } from "./sheet-menu-popover";
import { createSheetStructureActions } from "./sheet-menu-structure";

export function createSheetMenus(ctx: MenusContext) {
	const { state, q, table, bounds, selectColumn, selectRow, choose } = ctx;
	const { command, structure } = createSheetStructureActions(ctx);
	const clipboard = bindSheetClipboard(ctx);
	const { popover, openMenu } = createSheetMenuPopover(ctx);
	const items = createSheetMenuDefinitions(ctx, structure, clipboard);

	q("#more").onclick = (event) =>
		openMenu(event.currentTarget as HTMLElement, "More actions", items.more());
	q("#help").onclick = (event) =>
		popover(
			event.currentTarget as HTMLElement,
			"Keyboard shortcuts",
			"dialog",
			renderSheetShortcuts,
		);
	q("#download").onclick = (event) =>
		openMenu(event.currentTarget as HTMLElement, "Download", items.download());

	function gridMenu(target: Element | null, at: { x: number; y: number }) {
		if (!state.draft || !state.available) return;
		const td = target?.closest<HTMLElement>("td[data-row]"),
			rowHead = target?.closest<HTMLElement>("th[data-head]"),
			columnHead = target?.closest("thead th"),
			column = columnHead
				? state.headCells.indexOf(columnHead as HTMLTableCellElement)
				: -1,
			b = bounds();
		if (td) {
			const row = Number(td.dataset.row),
				col = Number(td.dataset.column);
			// Right-clicking outside the selection moves it, like a normal click.
			if (
				row < b.rowStart ||
				row > b.rowEnd ||
				col < b.columnStart ||
				col > b.columnEnd
			) {
				ctx.commitCell();
				choose(row, col);
			}
			openMenu(at, "Cell actions", items.cell());
		} else if (rowHead) {
			const row = Number(rowHead.dataset.head);
			if (row < b.rowStart || row > b.rowEnd) selectRow(row);
			openMenu(at, "Row actions", items.row());
		} else if (column >= 0) {
			if (column < b.columnStart || column > b.columnEnd) selectColumn(column);
			openMenu(at, "Column actions", items.column());
		}
	}
	table.addEventListener("contextmenu", (event) => {
		if (event.target === state.editing) return;
		event.preventDefault();
		gridMenu(event.target as Element, { x: event.clientX, y: event.clientY });
	});
	// Toolbar buttons act on the selection, so pressing one must not move focus
	// out of the grid or close the cell being typed in.
	q(".bar").addEventListener("mousedown", (event) => {
		if ((event.target as Element).closest("button")) event.preventDefault();
	});

	return { command, structure, popover, openMenu, act: items.act, gridMenu };
}
