import type {
	OsWorkbook,
	OsWorkbookCellFormat,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { copyBounds, parseClipboardTable } from "../lib/sheet-grid";
import { offsetFormula } from "../lib/workbook-references";
import {
	deleteColumns,
	deleteRows,
	freezePanes,
	insertColumns,
	insertRows,
	resizeColumn,
} from "../lib/workbook-rows-columns";
import { sortRange } from "../lib/workbook-sort-fill";
import {
	deleteSheet,
	duplicateSheet,
	moveSheet,
	renameSheet,
} from "../lib/workbook-sheets";
import type { Bounds } from "../lib/sheet-grid";
import type { SheetState } from "./sheet-client";
import type { SheetClientBridge } from "./sheet-sync";
import {
	OS_SHEET_MAX_COLUMNS as MAX_COLUMNS,
	OS_SHEET_MAX_ROWS as MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";

const SHORTCUTS: [string, string][] = [
	["Arrows", "Move; hold Shift to select a range"],
	["Ctrl/⌘ Arrows", "Jump to the edge of the data"],
	["Enter or F2", "Edit the cell; Escape cancels"],
	["Tab, Enter", "Move on, staying inside a selected range"],
	["Ctrl/⌘ C, X, V", "Copy, cut and paste"],
	["Ctrl/⌘ Z, Shift Z", "Undo and redo"],
	["Ctrl/⌘ B, I, U", "Bold, italic and underline"],
	["Ctrl/⌘ D, R", "Fill down and fill right"],
	["Drag the corner square", "Fill the selection down or right"],
	["Ctrl/⌘ F", "Find in the sheet; Enter for the next match"],
	[
		"While writing a formula",
		"Pick a function with ↑ ↓ and Enter; click or drag over cells to add them",
	],
	["Ctrl/⌘ Shift L", "Lock a reference: A1 → $A$1 → A$1 → $A1"],
	["Double-click a column edge", "Fit the column to its contents"],
	["Delete", "Clear the selected cells"],
	["Ctrl/⌘ S", "Save now (changes also save on their own)"],
	["Right-click", "More actions for cells, headings and tabs"],
];

type MenuItem =
	| "-"
	| {
			label: string;
			action: string;
			run: () => void;
			disabled?: boolean;
			danger?: boolean;
	  };

interface MenusContext {
	state: Pick<
		SheetState,
		| "draft"
		| "visitor"
		| "available"
		| "selection"
		| "editing"
		| "copied"
		| "headCells"
		| "closeMenu"
	>;
	root: HTMLElement;
	bridge: SheetClientBridge;
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	grid: HTMLElement;
	table: HTMLTableElement;
	toolbar: HTMLElement;
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	editable: () => boolean;
	note: (value: string, error?: boolean, time?: number) => void;
	blankColumn: (index: number) => { id: string; label: string; width: number };
	ensure: (row: number, column: number) => void;
	edit: (change: () => void) => void;
	workbook: (change: (workbook: OsWorkbook) => OsWorkbook) => void;
	put: (
		row: number,
		column: number,
		input: string,
		format?: OsWorkbookCellFormat,
	) => void;
	rowHeight: (s: OsWorkbookSheet, row: number) => number;
	columnWidth: (s: OsWorkbookSheet, column: number) => number;
	selectColumn: (column: number, extend?: boolean) => void;
	selectRow: (row: number, extend?: boolean) => void;
	renameColumn: (column: number) => void;
	choose: (row: number, column: number, extend?: boolean) => void;
	commitCell: () => void;
	clear: () => void;
	toggleFilter: () => void;
	download: (
		kind: "csv" | "xlsx" | "pdf",
		revisionHeader?: boolean,
	) => Promise<void>;
}

export function createSheetMenus(ctx: MenusContext) {
	const {
		state,
		root,
		bridge,
		q,
		grid,
		table,
		toolbar,
		sheet,
		bounds,
		blankColumn,
		put,
		rowHeight,
		columnWidth,
		selectColumn,
		selectRow,
		renameColumn,
		choose,
		clear,
	} = ctx;
	function command(
		label: string,
		value: string,
		apply: (value: string) => void,
	) {
		if (!ctx.editable()) return;
		const panel = q(".command"),
			input = q<HTMLInputElement>("#command-value");
		panel.hidden = false;
		q("#command-label").textContent = label;
		input.value = value;
		const finish = () => {
			panel.hidden = true;
			grid.focus();
			apply(input.value);
		};
		q("#command-apply").onclick = finish;
		input.onkeydown = (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				finish();
			}
			if (event.key === "Escape") {
				event.stopPropagation();
				panel.hidden = true;
				grid.focus();
			}
		};
		input.focus();
		input.select();
	}
	q("#command-cancel").onclick = () => {
		q(".command").hidden = true;
		grid.focus();
	};

	function structure(action: string) {
		ctx.commitCell();
		if (!ctx.editable()) return;
		const s = sheet(),
			b = bounds(),
			id = s.id,
			countRows = b.rowEnd - b.rowStart + 1,
			countCols = b.columnEnd - b.columnStart + 1;
		const apply = (change: (w: OsWorkbook) => OsWorkbook) =>
			ctx.workbook(change);
		switch (action) {
			case "add-sheet":
				if (state.draft!.workbook!.sheets.length >= 32) {
					ctx.note("A workbook can hold up to 32 sheets.", true);
					return;
				}
				command(
					"New sheet name",
					"Sheet " + (state.draft!.workbook!.sheets.length + 1),
					(name) => {
						const value = name.trim().slice(0, 120);
						if (
							!value ||
							state.draft!.workbook!.sheets.some(
								(item) => item.name.toLowerCase() === value.toLowerCase(),
							)
						) {
							ctx.note("Give the sheet a name no other sheet has.", true);
							return;
						}
						ctx.edit(() => {
							const next = {
								id: "sheet-" + crypto.randomUUID(),
								name: value,
								columns: [{ ...blankColumn(0), label: "A" }],
								rows: [],
								frozenRows: 0,
								frozenColumns: 0,
							};
							state.draft!.workbook!.sheets.push(next);
							state.draft!.workbook!.activeSheetId = next.id;
							state.selection = {
								anchor: { row: 0, column: 0 },
								focus: { row: 0, column: 0 },
							};
							grid.scrollTop = grid.scrollLeft = 0;
						});
					},
				);
				break;
			case "rename-sheet":
				command("Sheet name", s.name, (value) =>
					apply((w) => renameSheet(w, id, value)),
				);
				break;
			case "duplicate-sheet":
				apply((w) => duplicateSheet(w, id));
				break;
			case "delete-sheet":
				if (state.draft!.workbook!.sheets.length === 1) {
					ctx.note("A workbook needs at least one sheet.", true);
					return;
				}
				command('Type "delete" to delete ' + s.name, "", (value) => {
					if (value.trim().toLowerCase() === "delete") {
						apply((w) => deleteSheet(w, id));
					} else {
						ctx.note('Type "delete" to delete the sheet.', true);
					}
				});
				break;
			case "move-left":
			case "move-right": {
				const index = state.draft!.workbook!.sheets.findIndex(
					(item) => item.id === id,
				);
				apply((w) =>
					moveSheet(w, index, index + (action === "move-left" ? -1 : 1)),
				);
				break;
			}
			case "insert-row":
				if (s.rows.length + countRows > MAX_ROWS) {
					ctx.note(
						`A sheet can hold up to ${bridge.format.count(MAX_ROWS)} rows.`,
						true,
					);
					return;
				}
				apply((w) =>
					insertRows(w, id, Math.min(b.rowStart, s.rows.length), countRows),
				);
				break;
			case "delete-row":
				apply((w) => deleteRows(w, id, b.rowStart, countRows));
				break;
			case "insert-column":
				if (s.columns.length + countCols > MAX_COLUMNS) {
					ctx.note(`A sheet can hold up to ${MAX_COLUMNS} columns.`, true);
					return;
				}
				apply((w) =>
					insertColumns(
						w,
						id,
						Math.min(b.columnStart, s.columns.length),
						countCols,
					),
				);
				break;
			case "delete-column":
				if (countCols >= s.columns.length) {
					ctx.note("A sheet needs at least one column.", true);
					return;
				}
				apply((w) => deleteColumns(w, id, b.columnStart, countCols));
				break;
			case "rename-column":
				renameColumn(b.columnStart);
				break;
			case "row-height":
			case "column-width": {
				const isRowHeight = action === "row-height";
				const range = isRowHeight ? "20–600" : "36–640";
				command(
					`${isRowHeight ? "Row height" : "Column width"} (${range})`,
					String(
						isRowHeight
							? rowHeight(s, b.rowStart)
							: columnWidth(s, b.columnStart),
					),
					(value) => {
						const size = Number(value);
						if (value.trim() === "" || !Number.isFinite(size)) {
							ctx.note(`Enter a number from ${range} pixels.`, true);
							return;
						}
						apply((w) => {
							ctx.ensure(b.rowEnd, b.columnEnd);
							if (!isRowHeight) return resizeColumn(w, id, b.columnStart, size);
							// Rows without a height of their own keep the grid's default.
							const current = sheet();
							current.rowHeights = current.rows.map((_, i) =>
								i === b.rowStart
									? Math.round(Math.max(20, Math.min(600, size)))
									: rowHeight(current, i),
							);
							return w;
						});
					},
				);
				break;
			}
			case "freeze":
				apply((w) => freezePanes(w, id, b.rowStart, b.columnStart));
				break;
			case "unfreeze":
				apply((w) => freezePanes(w, id, 0, 0));
				break;
			case "filter-create":
			case "filter-remove":
				ctx.toggleFilter();
				break;
		}
	}
	function paste(value: string) {
		if (!ctx.editable()) return;
		ctx.commitCell();
		const cells = parseClipboardTable(value),
			origin = state.selection.focus,
			internal = state.copied?.data.tsv === value ? state.copied : undefined;
		const width = Math.max(...cells.map((row) => row.length));
		if (
			origin.row + cells.length > MAX_ROWS ||
			origin.column + width > MAX_COLUMNS
		) {
			ctx.note(
				`Paste exceeds the ${bridge.format.count(MAX_ROWS)} row × ${bridge.format.count(MAX_COLUMNS)} column sheet limit.`,
				true,
			);
			return;
		}
		if (cells.some((row) => row.some((item) => item.length > 8192))) {
			ctx.note("A pasted cell exceeds 8192 characters.", true);
			return;
		}
		ctx.edit(() => {
			for (let row = 0; row < cells.length; row++)
				for (let col = 0; col < cells[row]!.length; col++) {
					const source = internal?.data.cells[row]?.[col];
					put(
						origin.row + row,
						origin.column + col,
						source
							? internal?.cut
								? source.input
								: offsetFormula(
										source.input,
										origin.row - internal!.row,
										origin.column - internal!.column,
									)
							: cells[row]![col]!,
						source?.format,
					);
					if (source && !source.format)
						delete sheet().rows[origin.row + row]![origin.column + col]!.format;
				}
			state.selection = {
				anchor: { ...origin },
				focus: {
					row: origin.row + cells.length - 1,
					column: origin.column + width - 1,
				},
			};
		});
	}
	function copySelection(cut = false) {
		const b = bounds(),
			data = copyBounds(sheet(), b);
		state.copied = { data, row: b.rowStart, column: b.columnStart, cut };
		return data.tsv;
	}
	grid.addEventListener("copy", (event) => {
		if (state.editing || !state.draft) return;
		event.clipboardData?.setData("text/plain", copySelection());
		event.preventDefault();
	});
	grid.addEventListener("cut", (event) => {
		if (state.editing || !ctx.editable()) return;
		event.clipboardData?.setData("text/plain", copySelection(true));
		event.preventDefault();
		clear();
	});
	grid.addEventListener("paste", (event) => {
		if (state.editing) return;
		event.preventDefault();
		paste(event.clipboardData?.getData("text/plain") ?? "");
	});
	/** Copy, cut and paste from a menu, where no clipboard event is at hand. */
	function menuCopy(cut = false) {
		if (!state.draft || (cut && !ctx.editable())) return;
		const value = copySelection(cut);
		void navigator.clipboard?.writeText(value).catch(() => undefined);
		if (cut) clear();
	}
	async function menuPaste() {
		let value: string | undefined;
		try {
			value = await navigator.clipboard.readText();
		} catch {
			value = state.copied?.data.tsv;
		}
		if (value) paste(value);
		else ctx.note("Press Ctrl/⌘ V to paste.");
	}

	// ---- Menus ----------------------------------------------------------------

	let reopenGuard: { anchor: Element; until: number } | undefined;
	function popover(
		at: HTMLElement | { x: number; y: number },
		label: string,
		role: string,
		fill: (panel: HTMLElement, close: () => void) => void,
	) {
		state.closeMenu?.();
		const anchor = at instanceof HTMLElement ? at : undefined;
		// A second press on the button that opened a menu only closes it.
		if (
			anchor &&
			reopenGuard?.anchor === anchor &&
			Date.now() < reopenGuard.until
		)
			return;
		const panel = document.createElement("div");
		panel.className = "menu";
		panel.setAttribute("role", role);
		panel.setAttribute("aria-label", label);
		const close = () => {
			panel.remove();
			document.removeEventListener("mousedown", outside, true);
			window.removeEventListener("blur", close);
			anchor?.setAttribute("aria-expanded", "false");
			state.closeMenu = undefined;
		};
		const outside = (event: Event) => {
			if (panel.contains(event.target as Node)) return;
			if (anchor?.contains(event.target as Node))
				reopenGuard = { anchor, until: Date.now() + 400 };
			close();
		};
		fill(panel, close);
		panel.addEventListener("keydown", (event) => {
			const items = [
				...panel.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
			];
			const index = items.indexOf(document.activeElement as HTMLButtonElement);
			if (event.key === "Escape" || event.key === "Tab") {
				event.preventDefault();
				event.stopPropagation();
				close();
				(anchor ?? grid).focus();
			} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				event.stopPropagation();
				items[
					(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
						items.length
				]?.focus();
			}
		});
		root.append(panel);
		const box = anchor?.getBoundingClientRect(),
			x = box ? box.left : (at as { x: number }).x,
			y = box ? box.bottom + 4 : (at as { y: number }).y;
		panel.style.left =
			Math.max(8, Math.min(x, window.innerWidth - panel.offsetWidth - 8)) +
			"px";
		panel.style.top =
			Math.max(8, Math.min(y, window.innerHeight - panel.offsetHeight - 8)) +
			"px";
		anchor?.setAttribute("aria-expanded", "true");
		document.addEventListener("mousedown", outside, true);
		window.addEventListener("blur", close);
		state.closeMenu = close;
		panel.tabIndex = -1;
		(panel.querySelector<HTMLElement>("button:not(:disabled)") ?? panel).focus({
			preventScroll: true,
		});
	}
	function openMenu(
		at: HTMLElement | { x: number; y: number },
		label: string,
		items: MenuItem[],
	) {
		popover(at, label, "menu", (panel, close) => {
			for (const item of items) {
				if (item === "-") {
					if (panel.lastElementChild?.tagName === "BUTTON")
						panel.append(document.createElement("hr"));
					continue;
				}
				const button = document.createElement("button");
				button.type = "button";
				button.textContent = item.label;
				button.dataset.action = item.action;
				button.disabled = !!item.disabled;
				button.setAttribute("role", "menuitem");
				if (item.danger) button.className = "danger";
				button.onclick = () => {
					close();
					grid.focus();
					item.run();
				};
				panel.append(button);
			}
		});
	}
	const act = (
		label: string,
		action: string,
		extra: Partial<Exclude<MenuItem, "-">> = {},
	): MenuItem => ({
		label,
		action,
		run: () => structure(action),
		disabled: !ctx.editable(),
		...extra,
	});
	const clipboardItems = (): MenuItem[] => [
		{
			label: "Cut",
			action: "cut",
			run: () => menuCopy(true),
			disabled: !ctx.editable(),
		},
		{ label: "Copy", action: "copy", run: () => menuCopy() },
		{
			label: "Paste",
			action: "paste",
			run: () => void menuPaste(),
			disabled: !ctx.editable(),
		},
	];
	const clearItem = (): MenuItem => ({
		label: "Clear cells",
		action: "clear",
		run: clear,
		disabled: !ctx.editable(),
	});
	const rowItems = (): MenuItem[] => [
		act("Insert rows above", "insert-row"),
		act("Delete selected rows", "delete-row", { danger: true }),
	];
	const columnItems = (): MenuItem[] => [
		act("Insert columns before", "insert-column"),
		act("Delete selected columns", "delete-column", { danger: true }),
	];
	const sheetItems = (): MenuItem[] => [
		act("Rename sheet", "rename-sheet"),
		act("Duplicate sheet", "duplicate-sheet"),
		act("Move sheet left", "move-left"),
		act("Move sheet right", "move-right"),
		act("Delete sheet", "delete-sheet", { danger: true }),
	];
	const sortItems = (): MenuItem[] =>
		(
			[
				["Sort A to Z", "ascending"],
				["Sort Z to A", "descending"],
			] as const
		).map(([label, direction]) => ({
			label,
			action: "sort-" + direction,
			disabled: !ctx.editable(),
			run: () =>
				ctx.workbook((w) =>
					sortRange(
						w,
						sheet().id,
						bounds(),
						state.selection.focus.column,
						direction,
					),
				),
		}));
	/** Tools the toolbar had no room for stay reachable from More actions. */
	const overflowItems = (): MenuItem[] =>
		[
			...toolbar.querySelectorAll<HTMLButtonElement>(
				".group[hidden] button[title]",
			),
		].map((button) => ({
			label: button.title.replace(/ \(.*\)$/, ""),
			action: "tool-" + (button.id || button.dataset.format || button.title),
			disabled: button.disabled,
			run: () => button.click(),
		}));
	q("#more").onclick = (event) =>
		openMenu(event.currentTarget as HTMLElement, "More actions", [
			...overflowItems(),
			"-",
			...rowItems(),
			...columnItems(),
			"-",
			act("Rename column", "rename-column"),
			act("Row height", "row-height"),
			act("Column width", "column-width"),
			"-",
			act("Freeze up to the selection", "freeze"),
			act("Unfreeze", "unfreeze"),
			"-",
			sheet().filter
				? act("Remove filter", "filter-remove")
				: act("Create a filter", "filter-create"),
			"-",
			act("Add sheet", "add-sheet"),
			...sheetItems(),
		]);
	q("#help").onclick = (event) =>
		popover(
			event.currentTarget as HTMLElement,
			"Keyboard shortcuts",
			"dialog",
			(panel) => {
				panel.classList.add("keys");
				const title = document.createElement("h2"),
					list = document.createElement("dl");
				title.textContent = "Keyboard shortcuts";
				for (const [keys, what] of SHORTCUTS) {
					const term = document.createElement("dt"),
						detail = document.createElement("dd");
					term.textContent = keys;
					detail.textContent = what;
					list.append(term, detail);
				}
				panel.append(title, list);
			},
		);
	q("#download").onclick = (event) =>
		openMenu(event.currentTarget as HTMLElement, "Download", [
			{ label: "CSV file", action: "csv", run: () => void ctx.download("csv") },
			...(state.visitor
				? []
				: [
						{
							label: "Excel file",
							action: "xlsx",
							run: () => void ctx.download("xlsx"),
						},
						{
							label: "PDF",
							action: "pdf",
							run: () => void ctx.download("pdf"),
						},
						{
							label: "PDF with title and revision",
							action: "pdf-revision",
							run: () => void ctx.download("pdf", true),
						},
					]),
		]);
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
			openMenu(at, "Cell actions", [
				...clipboardItems(),
				"-",
				...rowItems(),
				...columnItems(),
				"-",
				clearItem(),
			]);
		} else if (rowHead) {
			const row = Number(rowHead.dataset.head);
			if (row < b.rowStart || row > b.rowEnd) selectRow(row);
			openMenu(at, "Row actions", [
				...clipboardItems(),
				"-",
				...rowItems(),
				act("Row height", "row-height"),
				act("Freeze up to the selection", "freeze"),
				"-",
				clearItem(),
			]);
		} else if (column >= 0) {
			if (column < b.columnStart || column > b.columnEnd) selectColumn(column);
			openMenu(at, "Column actions", [
				...clipboardItems(),
				"-",
				...columnItems(),
				act("Rename column", "rename-column"),
				act("Column width", "column-width"),
				act("Freeze up to the selection", "freeze"),
				"-",
				...sortItems(),
				"-",
				clearItem(),
			]);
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

	return { command, structure, popover, openMenu, act, gridMenu };
}
