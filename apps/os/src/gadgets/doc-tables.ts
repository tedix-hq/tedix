import { CellSelection } from "@tiptap/pm/tables";
import type { Editor } from "./doc-engine";
import type { DocPopovers } from "./doc-popovers";

export function createDocTables(context: {
	editor: Editor | undefined;
	run: () => ReturnType<Editor["chain"]>;
	popovers: DocPopovers;
	page: HTMLElement;
	tablePicker: HTMLElement;
	tableMenu: HTMLElement;
	tablePills: HTMLButtonElement[];
	isDragging: () => boolean;
}) {
	const {
		run,
		popovers: { showPop, closePop },
		page,
		tablePicker,
		tableMenu,
		tablePills,
		isDragging,
	} = context;
	// ---- Tables: a size picker, and pills on the column and row under the pointer ----
	/** "Insert table": an 8 × 8 grid; pointer or arrow keys choose the size. */
	function openTablePicker(anchor: HTMLElement) {
		if (!context.editor) return;
		let columns = 3,
			rows = 3;
		const label = document.createElement("p");
		const grid = document.createElement("div");
		grid.className = "doc-table-grid";
		grid.tabIndex = 0;
		const cells: HTMLElement[] = [];
		const paintGrid = () => {
			label.textContent = `${columns} × ${rows}`;
			cells.forEach((cell, index) =>
				cell.classList.toggle(
					"on",
					index % 8 < columns && Math.floor(index / 8) < rows,
				),
			);
		};
		const insert = () => {
			closePop(tablePicker);
			run().insertTable({ rows, cols: columns, withHeaderRow: true }).run();
		};
		for (let index = 0; index < 64; index++) {
			const cell = document.createElement("i");
			cell.onmouseenter = () => {
				columns = (index % 8) + 1;
				rows = Math.floor(index / 8) + 1;
				paintGrid();
			};
			cell.onclick = insert;
			cells.push(cell);
		}
		grid.append(...cells);
		grid.onkeydown = (event) => {
			const moves: Record<string, [number, number]> = {
				ArrowRight: [1, 0],
				ArrowLeft: [-1, 0],
				ArrowDown: [0, 1],
				ArrowUp: [0, -1],
			};
			const move = moves[event.key];
			if (move) {
				event.preventDefault();
				event.stopPropagation();
				columns = Math.max(1, Math.min(8, columns + move[0]));
				rows = Math.max(1, Math.min(8, rows + move[1]));
				paintGrid();
			} else if (event.key === "Enter") {
				event.preventDefault();
				event.stopPropagation();
				insert();
			}
		};
		const title = document.createElement("p");
		title.className = "doc-table-title";
		title.textContent = "Insert table";
		tablePicker.replaceChildren(title, grid, label);
		paintGrid();
		const box = anchor.getBoundingClientRect();
		showPop(
			{ pop: tablePicker, owner: anchor, kind: "dialog" },
			{ left: box.left, top: box.bottom + 4 },
		);
		grid.focus();
	}
	let tableCell: HTMLElement | undefined;
	function hideTableControls() {
		tableCell = undefined;
		for (const node of tablePills) node.hidden = true;
	}
	/** The cell's position in the document, to put the caret in it. */
	const cellPos = (cell: HTMLElement) => context.editor!.view.posAtDOM(cell, 0);
	page.addEventListener("mousemove", (event) => {
		if (!context.editor?.isEditable || isDragging()) return;
		const target = event.target as HTMLElement;
		if (target.closest?.(".doc-table-pill,.doc-table-add")) return;
		const cell = target.closest?.<HTMLElement>(".tiptap td, .tiptap th");
		const table = cell?.closest("table") as HTMLTableElement | null;
		if (!cell || !table) {
			if (!target.closest?.(".tiptap table")) hideTableControls();
			return;
		}
		tableCell = cell;
		const tableBox = table.getBoundingClientRect(),
			cellBox = cell.getBoundingClientRect();
		const [columnPill, rowPill, addRow, addColumn] = tablePills;
		Object.assign(columnPill!.style, {
			left: `${cellBox.left + scrollX + cellBox.width / 2 - 12}px`,
			top: `${tableBox.top + scrollY - 6}px`,
		});
		Object.assign(rowPill!.style, {
			left: `${tableBox.left + scrollX - 6}px`,
			top: `${cellBox.top + scrollY + cellBox.height / 2 - 12}px`,
		});
		Object.assign(addRow!.style, {
			left: `${tableBox.left + scrollX}px`,
			top: `${tableBox.bottom + scrollY + 2}px`,
			width: `${tableBox.width}px`,
		});
		Object.assign(addColumn!.style, {
			left: `${tableBox.right + scrollX + 2}px`,
			top: `${tableBox.top + scrollY}px`,
			height: `${tableBox.height}px`,
		});
		for (const node of tablePills) node.hidden = false;
	});
	/** A pill's menu: insert or delete the column or row under the pointer. */
	function openTableMenu(
		kind: "column" | "row" | "cells",
		at: { left: number; top: number },
		anchor?: HTMLElement,
	) {
		if (!context.editor?.isEditable || !tableCell?.isConnected) {
			hideTableControls();
			return;
		}
		const cell = tableCell,
			row = cell.parentElement as HTMLTableRowElement,
			header = row.rowIndex === 0 && cell.tagName === "TH";
		// Cells the person dragged across stay chosen: the menu acts on all of them.
		const chosen =
			context.editor.state.selection instanceof CellSelection &&
			cell.classList.contains("selectedCell");
		const chain = () =>
			chosen
				? context.editor!.chain().focus()
				: context.editor!.chain().focus().setTextSelection(cellPos(cell));
		if (!chosen) chain().run();
		const item = (label: string, run: () => unknown, danger = false) => {
			const node = document.createElement("button");
			node.type = "button";
			node.setAttribute("role", "menuitem");
			node.textContent = label;
			if (danger) node.className = "doc-danger";
			node.onmousedown = (event) => event.preventDefault();
			node.onclick = () => {
				if (context.editor?.isEditable && cell.isConnected) run();
				closePop(tableMenu);
				hideTableControls();
			};
			return node;
		};
		const can = context.editor.can();
		const merging = [
			...(can.mergeCells()
				? [item("Merge cells", () => chain().mergeCells().run())]
				: []),
			...(can.splitCell()
				? [item("Split cell", () => chain().splitCell().run())]
				: []),
		];
		if (merging.length && kind !== "cells")
			merging.push(document.createElement("hr") as never);
		const items =
			kind === "cells"
				? merging
				: kind === "column"
					? [
							...merging,
							item("Insert left", () => chain().addColumnBefore().run()),
							item("Insert right", () => chain().addColumnAfter().run()),
							document.createElement("hr"),
							item("Delete column", () => chain().deleteColumn().run(), true),
						]
					: [
							...merging,
							...(header
								? []
								: [item("Insert above", () => chain().addRowBefore().run())]),
							item("Insert below", () => chain().addRowAfter().run()),
							...(row.rowIndex === 0
								? [
										item(`${header ? "✓ " : ""}Header row`, () =>
											chain().toggleHeaderRow().run(),
										),
									]
								: []),
							document.createElement("hr"),
							item(
								header ? "Delete header row" : "Delete row",
								() =>
									row.closest("table")?.rows.length === 1
										? chain().deleteTable().run()
										: chain().deleteRow().run(),
								true,
							),
						];
		tableMenu.replaceChildren(...items);
		showPop({ pop: tableMenu, owner: anchor, kind: "menu" }, at);
	}
	/** Right-click on cells chosen by dragging, or on a merged cell. */
	page.addEventListener("contextmenu", (event) => {
		const cell = (event.target as HTMLElement).closest?.<HTMLTableCellElement>(
			".tiptap td, .tiptap th",
		);
		if (!cell || !context.editor?.isEditable) return;
		const several =
			cell.classList.contains("selectedCell") &&
			context.editor.can().mergeCells();
		if (!several && cell.colSpan === 1 && cell.rowSpan === 1) return;
		event.preventDefault();
		tableCell = cell;
		openTableMenu("cells", { left: event.clientX, top: event.clientY });
	});
	const [columnPill, rowPill, addRowBar, addColumnBar] = tablePills;
	for (const node of tablePills)
		node.onmousedown = (event) => event.preventDefault();
	const pillMenu = (kind: "column" | "row", pill: HTMLButtonElement) => {
		pill.onclick = () => {
			const box = pill.getBoundingClientRect();
			openTableMenu(kind, { left: box.left, top: box.bottom + 4 }, pill);
		};
	};
	pillMenu("column", columnPill!);
	pillMenu("row", rowPill!);
	/** Put the caret in the table's last cell, so a row or column is added at the end. */
	const toLastCell = () => {
		const editor = context.editor;
		if (!editor?.isEditable || !tableCell?.isConnected) {
			hideTableControls();
			return;
		}
		const table = tableCell.closest("table");
		const cells = table?.querySelectorAll<HTMLElement>("td, th");
		const last = cells?.[cells.length - 1];
		return last
			? editor.chain().focus().setTextSelection(cellPos(last))
			: undefined;
	};
	addRowBar!.onclick = () => toLastCell()?.addRowAfter().run();
	addColumnBar!.onclick = () => toLastCell()?.addColumnAfter().run();

	return { openTablePicker };
}
