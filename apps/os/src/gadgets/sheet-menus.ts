import { bindSheetClipboard } from "./sheet-menu-clipboard";
import { createSheetColorRules } from "./sheet-color-rules";
import type { MenusContext } from "./sheet-menu-context";
import {
	createSheetMenuDefinitions,
	renderSheetShortcuts,
} from "./sheet-menu-definitions";
import { createSheetMenuPopover } from "./sheet-menu-popover";
import { createSheetStructureActions } from "./sheet-menu-structure";
import { sheetSourceMenu } from "./sheet-source-menu";

export function createSheetMenus(ctx: MenusContext) {
	const { state, q, table, bounds, selectColumn, selectRow, choose } = ctx;
	const { command, structure } = createSheetStructureActions(ctx);
	const clipboard = bindSheetClipboard(ctx);
	const { popover, openMenu } = createSheetMenuPopover(ctx);
	const items = createSheetMenuDefinitions(
		ctx,
		structure,
		clipboard,
		createSheetColorRules(ctx, popover),
		() => sheetSourceMenu(ctx, popover),
	);

	const more = q("#more");
	const shortcuts = (anchor: HTMLElement) =>
		popover(
			anchor,
			germanCopy("Keyboard shortcuts", "Tastenkürzel"),
			"dialog",
			renderSheetShortcuts,
		);
	const formatting = () =>
		popover(
			more,
			germanCopy("Formatting options", "Formatoptionen"),
			"dialog",
			(panel, close) => {
				panel.classList.add("format-options");
				const fields = [
					"#font-family",
					"#borders",
					"#font-size",
					"#text-color",
					"#fill-color",
					"#number-format",
				];
				const restore = fields.map((selector) => {
					const field = q(selector);
					const placeholder = document.createComment("");
					field.replaceWith(placeholder);
					const label = document.createElement("label");
					label.textContent = field.getAttribute("aria-label");
					label.append(field);
					panel.append(label);
					return () => placeholder.replaceWith(field);
				});
				const done = document.createElement("button");
				done.type = "button";
				done.textContent = germanCopy("Done", "Fertig");
				done.onclick = () => {
					close();
					more.focus();
				};
				panel.append(done);
				return () => {
					if (panel.contains(document.activeElement))
						(document.activeElement as HTMLElement).blur();
					for (const putBack of restore) putBack();
				};
			},
			{ form: true },
		);

	more.onclick = () =>
		openMenu(
			more,
			germanCopy("More actions", "Weitere Aktionen"),
			items.more(formatting, () => shortcuts(more)),
			{
				groupJumpLabel: matchMedia("(max-width:480px),(pointer:coarse)").matches
					? germanCopy("Jump to group", "Zur Gruppe springen")
					: undefined,
			},
		);
	q("#help").onclick = (event) => shortcuts(event.currentTarget as HTMLElement);
	q("#download").onclick = (event) =>
		openMenu(
			event.currentTarget as HTMLElement,
			germanCopy("Download", "Herunterladen"),
			items.download(),
		);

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
			openMenu(at, germanCopy("Cell actions", "Zellaktionen"), items.cell());
		} else if (rowHead) {
			const row = Number(rowHead.dataset.head);
			if (row < b.rowStart || row > b.rowEnd) selectRow(row);
			openMenu(at, germanCopy("Row actions", "Zeilenaktionen"), items.row());
		} else if (column >= 0) {
			if (column < b.columnStart || column > b.columnEnd) selectColumn(column);
			openMenu(
				at,
				germanCopy("Column actions", "Spaltenaktionen"),
				items.column(),
			);
		}
	}
	table.addEventListener("contextmenu", (event) => {
		if (event.target === state.editing) return;
		event.preventDefault();
		if (event.ctrlKey && (event.target as Element).closest("td.cell-link"))
			return;
		gridMenu(event.target as Element, { x: event.clientX, y: event.clientY });
	});
	// Toolbar buttons act on the selection, so pressing one must not move focus
	// out of the grid or close the cell being typed in.
	q(".bar").addEventListener("mousedown", (event) => {
		if ((event.target as Element).closest("button")) event.preventDefault();
	});

	return {
		command,
		structure,
		popover,
		openMenu,
		act: items.act,
		gridMenu,
		pasteTable: clipboard.paste,
	};
}
import { germanCopy } from "@/shared/os-copy-de";
