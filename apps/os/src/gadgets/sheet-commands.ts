import { workbookBorderSides } from "@tedix/api-contract/utils/workbook-borders";
import { isDateColumnHeader } from "@tedix/api-contract/utils/workbook-dates";
import type {
	OsWorkbookCellFormat,
	OsWorkbookPivot,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	OS_SHEET_MAX_COLUMNS as MAX_COLUMNS,
	OS_SHEET_MAX_ROWS as MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	osWorkbookPivotFields,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import { germanCopy } from "@/shared/os-copy-de";
import {
	columnLabel,
	jumpToDataEdge,
	type Bounds,
	type Coordinate,
} from "../lib/sheet-grid";
import { insertColumns, insertRows } from "../lib/workbook-rows-columns";
import {
	autoSum,
	fillRange,
	sortBounds,
	sortHasHeaders,
	sortRange,
} from "../lib/workbook-sort-fill";
import { refreshPivotSheet } from "../lib/workbook-visuals";
import type { createSheetFind } from "./sheet-find";
import type { createSheetFormulaEditor } from "./sheet-formula-editor";
import { HEAD, ROW } from "./sheet-grid-metrics";
import type { createSheetMenus } from "./sheet-menus";
import type { SheetState } from "./sheet-state";
import type { createSheetSync } from "./sheet-sync";
import type { SheetClientBridge } from "./sheet-sync-types";

type Sync = ReturnType<typeof createSheetSync>;
type Editor = ReturnType<typeof createSheetFormulaEditor>;
type Menus = ReturnType<typeof createSheetMenus>;
type Find = ReturnType<typeof createSheetFind>;

interface CommandsContext {
	state: SheetState;
	root: HTMLElement;
	grid: HTMLElement;
	table: HTMLTableElement;
	formula: HTMLInputElement;
	tabs: HTMLSelectElement;
	formatToggles: HTMLButtonElement[];
	alignToggles: HTMLButtonElement[];
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	bridge: SheetClientBridge;
	comments: { start: () => void };
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	dimensions: () => { rows: number; columns: number };
	touched: Set<string>;
	put: (
		row: number,
		column: number,
		input: string,
		format?: OsWorkbookCellFormat,
	) => void;
	cellAt: (row: number, column: number) => Element | undefined;
	choose: (row: number, column: number, extend?: boolean) => void;
	reveal: (point?: Coordinate) => void;
	selectAll: () => void;
	selectRow: (row: number) => void;
	selectColumn: (column: number) => void;
	syncChrome: () => void;
	syncGrid: () => void;
	sync: Pick<
		Sync,
		| "undo"
		| "redo"
		| "landed"
		| "editable"
		| "note"
		| "retainSoon"
		| "syncRetainedDraft"
		| "ensure"
		| "edit"
		| "rangeWorkbook"
		| "workbook"
		| "history"
		| "undoLanded"
		| "external"
		| "save"
	>;
	editor: Pick<
		Editor,
		"commitCell" | "commitFormula" | "startEdit" | "advance"
	>;
	// Created after this module; read when a key or button needs them.
	structure: Menus["structure"];
	gridMenu: Menus["gridMenu"];
	findBar: Find["findBar"];
	showMatch: Find["showMatch"];
	openFind: Find["openFind"];
}

export function createSheetCommands(ctx: CommandsContext) {
	const {
		state,
		root,
		grid,
		table,
		formula,
		tabs,
		formatToggles,
		alignToggles,
		q,
		bridge,
		sheet,
		bounds,
		dimensions,
		touched,
		put,
		cellAt,
		choose,
		reveal,
		selectAll,
		syncChrome,
		syncGrid,
	} = ctx;
	const {
		undo,
		redo,
		landed,
		editable,
		note,
		retainSoon,
		syncRetainedDraft,
		ensure,
		edit,
		rangeWorkbook,
		workbook,
		history,
		undoLanded,
		external,
		save,
	} = ctx.sync;
	const { commitCell, commitFormula, startEdit, advance } = ctx.editor;
	function format(
		patch:
			| Partial<OsWorkbookCellFormat>
			| null
			| ((
					format: OsWorkbookCellFormat | undefined,
					row: number,
					col: number,
					range: Bounds,
			  ) => Partial<OsWorkbookCellFormat>),
	) {
		commitCell();
		const b = bounds();
		edit(() => {
			ensure(b.rowEnd, b.columnEnd);
			for (let row = b.rowStart; row <= b.rowEnd; row++)
				for (let col = b.columnStart; col <= b.columnEnd; col++) {
					const cell = sheet().rows[row]![col] ?? { input: "", value: null };
					const value =
						typeof patch === "function"
							? patch(cell.format, row, col, b)
							: patch;
					const next = value ? { ...cell.format, ...value } : undefined;
					if (next && next.fontFamily === undefined) delete next.fontFamily;
					if (next && next.borders === undefined) delete next.borders;
					if (next && next.currency === undefined) delete next.currency;
					if (next && next.decimals === undefined) delete next.decimals;
					sheet().rows[row]![col] = { ...cell, format: next };
				}
		});
	}
	function clear() {
		commitCell();
		const b = bounds();
		edit(() => {
			for (let row = b.rowStart; row <= b.rowEnd; row++) {
				// Nobody means to clear a row they cannot see.
				if (state.hiddenRows.has(row)) continue;
				for (let col = b.columnStart; col <= b.columnEnd; col++)
					if (sheet().rows[row]?.[col]) put(row, col, "");
			}
		});
	}
	function switchTab(id: string) {
		if (state.busy || !state.draft || !state.available || state.destroyed)
			return;
		if (
			!state.draft.workbook.sheets.some(
				(item) => item.id === id && !item.hidden,
			)
		)
			return;
		commitCell();
		commitFormula();
		if (id === sheet().id) return;
		touched.delete(id);
		state.tabBounds = undefined;
		state.draft.workbook!.activeSheetId = id;
		state.selection = {
			anchor: { row: 0, column: 0 },
			focus: { row: 0, column: 0 },
		};
		grid.scrollTop = grid.scrollLeft = 0;
		syncGrid();
		bridge.reportFocus?.(null);
		if (state.dirty) retainSoon();
	}

	const arrows: Record<string, { row: number; column: number }> = {
		ArrowUp: { row: -1, column: 0 },
		ArrowDown: { row: 1, column: 0 },
		ArrowLeft: { row: 0, column: -1 },
		ArrowRight: { row: 0, column: 1 },
	};
	table.onkeydown = (event) => {
		if (
			event.target !== table ||
			event.isComposing ||
			state.editing ||
			!state.draft ||
			state.busy ||
			!state.available
		)
			return;
		const mod = event.ctrlKey || event.metaKey,
			key = event.key.toLowerCase();
		if (event.key === "Escape" && state.tabBounds && ctx.findBar.hidden) {
			event.preventDefault();
			event.stopPropagation();
			choose(state.selection.focus.row, state.selection.focus.column);
			reveal();
			return;
		}
		if (mod && key === "f") {
			event.preventDefault();
			ctx.openFind();
			return;
		}
		if (mod && event.altKey && event.code === "KeyM") {
			event.preventDefault();
			ctx.comments.start();
			return;
		}
		if (mod && key === "g" && !ctx.findBar.hidden) {
			event.preventDefault();
			ctx.showMatch(event.shiftKey ? -1 : 1);
			return;
		}
		if (mod && ["s", "z", "y", "a", "b", "i", "u", "d", "r"].includes(key)) {
			event.preventDefault();
			if (key === "s") void save(true);
			else if (
				key === "z" &&
				!event.shiftKey &&
				state.offering &&
				landed.undoable
			)
				// The agent's change is the newest one: undo takes that back first.
				undoLanded();
			else if (key === "z")
				history(event.shiftKey ? redo : undo, event.shiftKey ? undo : redo);
			else if (key === "y") history(redo, undo);
			else if (key === "a") selectAll();
			else if (["b", "i", "u"].includes(key)) {
				const name =
					key === "b" ? "bold" : key === "i" ? "italic" : "underline";
				format({
					[name]:
						!sheet().rows[state.selection.focus.row]?.[
							state.selection.focus.column
						]?.format?.[name],
				});
			} else
				rangeWorkbook((w) =>
					fillRange(
						w,
						sheet().id,
						bounds(),
						key === "d" ? "down" : "right",
						state.hiddenRows,
					),
				);
			return;
		}
		if (
			event.key === " " &&
			!event.altKey &&
			!event.metaKey &&
			(event.ctrlKey || event.shiftKey)
		) {
			event.preventDefault();
			if (event.ctrlKey && event.shiftKey) selectAll();
			else if (event.ctrlKey) ctx.selectColumn(state.selection.focus.column);
			else ctx.selectRow(state.selection.focus.row);
			return;
		}
		const delta = arrows[event.key];
		if (delta) {
			event.preventDefault();
			const point = mod
				? jumpToDataEdge(sheet(), state.selection.focus, delta)
				: {
						row: state.selection.focus.row + delta.row,
						column: state.selection.focus.column + delta.column,
					};
			choose(point.row, point.column, event.shiftKey);
			reveal();
		} else if (event.key === "Enter") {
			event.preventDefault();
			advance("vertical", event.shiftKey ? -1 : 1);
		} else if (event.key === "Home" || event.key === "End") {
			event.preventDefault();
			choose(
				mod
					? event.key === "Home"
						? 0
						: dimensions().rows - 1
					: state.selection.focus.row,
				event.key === "Home" ? 0 : dimensions().columns - 1,
				event.shiftKey,
			);
			reveal();
		} else if (event.key === "PageDown" || event.key === "PageUp") {
			event.preventDefault();
			const page = Math.max(
				1,
				Math.floor(((grid.clientHeight || 420) - HEAD) / ROW) - 1,
			);
			choose(
				Math.max(
					0,
					state.selection.focus.row + (event.key === "PageDown" ? page : -page),
				),
				state.selection.focus.column,
				event.shiftKey,
			);
			reveal();
		} else if (event.key === "F2") {
			event.preventDefault();
			startEdit();
		} else if (
			event.key === "ContextMenu" ||
			(event.key === "F10" && event.shiftKey)
		) {
			event.preventDefault();
			reveal();
			const cell = cellAt(
					state.selection.focus.row,
					state.selection.focus.column,
				),
				box = cell?.getBoundingClientRect();
			if (cell && box) ctx.gridMenu(cell, { x: box.left + 8, y: box.bottom });
		} else if (event.key === "Delete" || event.key === "Backspace") {
			event.preventDefault();
			clear();
		} else if (
			event.key.length === 1 &&
			// Many keyboards type €, @ and similar with Option or AltGr.
			(event.altKey ? !event.metaKey && !/^[a-z0-9 ]$/i.test(event.key) : !mod)
		) {
			event.preventDefault();
			startEdit(event.key);
		}
	};
	formula.onkeydown = (event) => {
		if (event.isComposing) return;
		if (event.key === "Enter") {
			event.preventDefault();
			commitFormula();
			table.focus({ preventScroll: true });
		} else if (event.key === "Escape") {
			event.preventDefault();
			state.formulaDirty = false;
			formula.blur();
			syncChrome();
			table.focus({ preventScroll: true });
			syncRetainedDraft();
			external();
		} else if (
			(event.ctrlKey || event.metaKey) &&
			event.key.toLowerCase() === "s"
		) {
			event.preventDefault();
			void save(true);
		}
	};
	root.addEventListener("keydown", (event) => {
		if (
			!event.defaultPrevented &&
			(event.ctrlKey || event.metaKey) &&
			event.key.toLowerCase() === "s"
		) {
			event.preventDefault();
			void save(true);
		}
	});
	for (const button of formatToggles)
		button.onclick = () => {
			const key = button.dataset.format as
				| "bold"
				| "italic"
				| "underline"
				| "strike"
				| "wrap";
			format({
				[key]:
					!sheet().rows[state.selection.focus.row]?.[
						state.selection.focus.column
					]?.format?.[key],
			});
		};
	const font = q<HTMLSelectElement>("#font-family");
	font.onchange = () => format({ fontFamily: font.value || undefined });

	const borders = q<HTMLSelectElement>("#borders");
	borders.onchange = () => {
		const action = borders.value;
		borders.value = "";
		if (!action) return;
		format((current, row, col, range) => {
			if (action === "none") return { borders: undefined };
			const edges = {
				left: col === range.columnStart,
				right: col === range.columnEnd,
				top: row === range.rowStart,
				bottom: row === range.rowEnd,
			};
			const next = action === "all" ? {} : { ...current?.borders };
			for (const side of workbookBorderSides) {
				if (
					(action === "all" &&
						(edges[side] || side === "right" || side === "bottom")) ||
					(edges[side] && (action === "outside" || action === side))
				)
					next[side] = { style: "thin" };
			}
			return { borders: Object.keys(next).length ? next : undefined };
		});
	};
	q<HTMLInputElement>("#font-size").onchange = (event) =>
		format({
			fontSize: Math.max(
				6,
				Math.min(
					96,
					Math.round(Number((event.target as HTMLInputElement).value) || 13),
				),
			),
		});
	q<HTMLInputElement>("#text-color").onchange = (event) =>
		format({ textColor: (event.target as HTMLInputElement).value });
	q<HTMLInputElement>("#fill-color").onchange = (event) =>
		format({ fillColor: (event.target as HTMLInputElement).value });
	q<HTMLSelectElement>("#align").onchange = (event) =>
		format({
			horizontalAlign: (event.target as HTMLSelectElement).value as
				| "left"
				| "right"
				| "center",
		});
	q<HTMLSelectElement>("#number-format").onchange = (event) => {
		const [numberFormat, currency] = (
			event.target as HTMLSelectElement
		).value.split(":");
		format({
			numberFormat: numberFormat as OsWorkbookCellFormat["numberFormat"],
			currency,
			// 350,5 is 350,50 € once it is an amount of money.
			...(numberFormat === "currency" ? { decimals: undefined } : {}),
		});
	};
	q<HTMLInputElement>("#decimals").onchange = (event) =>
		format({
			decimals: Math.max(
				0,
				Math.min(
					15,
					Math.round(Number((event.target as HTMLInputElement).value) || 0),
				),
			),
		});
	// The icon buttons drive the same fields the dropdown and number box did.
	const setField = (selector: string, value: string) => {
		const field = q<HTMLInputElement | HTMLSelectElement>(selector);
		field.value = value;
		field.dispatchEvent(new Event("change", { bubbles: true }));
	};
	for (const button of alignToggles)
		button.onclick = () => setField("#align", button.dataset.align!);
	const stepDecimals = (by: number) =>
		setField(
			"#decimals",
			String(
				Math.max(
					0,
					Math.min(15, Number(q<HTMLInputElement>("#decimals").value) + by),
				),
			),
		);
	q("#dec-less").onclick = () => stepDecimals(-1);
	q("#dec-more").onclick = () => stepDecimals(1);
	q("#clear-format").onclick = () => format(null);
	q("#undo").onclick = () => history(undo, redo);
	q("#redo").onclick = () => history(redo, undo);
	q("#clear").onclick = clear;
	q("#add-row").onclick = () => {
		if (!editable()) return;
		if (sheet().rows.length >= MAX_ROWS) {
			note(
				`A sheet can hold up to ${bridge.format.count(MAX_ROWS)} rows.`,
				true,
			);
			return;
		}
		workbook((w) => insertRows(w, sheet().id, sheet().rows.length, 1));
	};
	q("#add-column").onclick = () => {
		if (!editable()) return;
		if (sheet().columns.length >= MAX_COLUMNS) {
			note(`A sheet can hold up to ${MAX_COLUMNS} columns.`, true);
			return;
		}
		workbook((w) => insertColumns(w, sheet().id, sheet().columns.length, 1));
	};
	q("#add-sheet").onclick = () => ctx.structure("add-sheet");
	const pivotButton = q("#add-pivot");
	const pivotDialog = q<HTMLDialogElement>("#pivot-dialog");
	const pivotForm = q<HTMLFormElement>("#pivot-form");
	const pivotHeaders = q<HTMLInputElement>("#pivot-headers");
	const pivotRow = q<HTMLSelectElement>("#pivot-row");
	const pivotColumn = q<HTMLSelectElement>("#pivot-column");
	const pivotValue = q<HTMLSelectElement>("#pivot-value");
	const pivotAggregate = q<HTMLSelectElement>("#pivot-aggregate");
	const pivotCombineCurrencies = q<HTMLInputElement>(
		"#pivot-combine-currencies",
	);
	const pivotError = q("#pivot-error");
	pivotButton.setAttribute("aria-haspopup", "dialog");
	q("#pivot-cancel").onclick = () => pivotDialog.close();
	pivotButton.onclick = () => {
		if (!editable()) return;
		commitCell();
		commitFormula();
		const source = sheet();
		const selected = bounds();
		if (selected.columnStart >= source.columns.length) {
			note("Select some source data first.", true);
			return;
		}
		if (state.draft!.workbook!.sheets.length >= 32) {
			note("A workbook can hold up to 32 sheets.", true);
			return;
		}
		const sourceRange = workbookRangeText(selected);
		q("#pivot-source").textContent =
			`${source.name} · ${sourceRange}. ${germanCopy(
				"The pivot uses only this range. To include other rows or columns, close this dialog and select them first.",
				"Die Pivot-Tabelle verwendet nur diesen Bereich. Schließe dieses Fenster und wähle weitere Zeilen oder Spalten aus, um sie einzubeziehen.",
			)}`;
		pivotHeaders.disabled = selected.rowStart === selected.rowEnd;
		pivotHeaders.checked = !pivotHeaders.disabled;
		pivotAggregate.value = "sum";
		pivotCombineCurrencies.checked = false;
		pivotError.hidden = true;
		const fillFields = (preserve: boolean) => {
			const fields = osWorkbookPivotFields(
				source,
				selected,
				pivotHeaders.checked,
			);
			for (const [select, placeholder] of [
				[pivotRow, "Choose a field"],
				[pivotColumn, "None"],
				[pivotValue, "Choose a field"],
			] as const) {
				const previous = preserve ? select.value : "";
				select.replaceChildren(
					new Option(placeholder, ""),
					...fields.map((field) => {
						const letter = columnLabel(field.column);
						const label =
							field.label === letter ? letter : `${field.label} · ${letter}`;
						return new Option(label, field.id);
					}),
				);
				select.value = previous;
			}
		};
		fillFields(false);
		pivotHeaders.onchange = () => fillFields(true);
		pivotForm.onsubmit = (event) => {
			event.preventDefault();
			const showError = (message: string) => {
				pivotError.textContent = message;
				pivotError.hidden = false;
			};
			if (!editable() || sheet().id !== source.id) {
				showError(
					"The source sheet changed. Close this dialog and select the data again.",
				);
				return;
			}
			const sheets = state.draft!.workbook!.sheets;
			if (sheets.length >= 32) {
				showError("A workbook can hold up to 32 sheets.");
				return;
			}
			const pivot: OsWorkbookPivot = {
				sourceSheetId: source.id,
				sourceRange,
				firstRowHeaders: pivotHeaders.checked,
				fieldKey: "columnId",
				rowField: pivotRow.value,
				columnField: pivotColumn.value,
				valueField: pivotValue.value,
				aggregate: pivotAggregate.value as OsWorkbookPivot["aggregate"],
				showRowTotals: true,
				showColumnTotals: true,
				...(pivotCombineCurrencies.checked && {
					allowMixedCurrencyTotals: true,
				}),
				filterField: "",
				filterValues: [],
			};
			let name = "Pivot",
				suffix = 2;
			while (
				sheets.some((item) => item.name.toLowerCase() === name.toLowerCase())
			)
				name = `Pivot ${suffix++}`;
			const next = refreshPivotSheet(sheet(), pivot, undefined, name);
			if (!next) {
				showError(
					"These fields or this range do not fit a pivot table. Try a smaller range or choose different fields.",
				);
				return;
			}
			pivotDialog.close();
			workbook((value) => ({
				...value,
				activeSheetId: next.id,
				sheets: [...value.sheets, next],
			}));
		};
		pivotDialog.showModal();
		q("#pivot-row").focus();
	};
	tabs.onchange = () => switchTab(tabs.value);
	q("#sum").onclick = () => workbook((w) => autoSum(w, sheet().id, bounds()));
	q("#fill-down").onclick = () =>
		rangeWorkbook((w) =>
			fillRange(w, sheet().id, bounds(), "down", state.hiddenRows),
		);
	q("#fill-right").onclick = () =>
		rangeWorkbook((w) =>
			fillRange(w, sheet().id, bounds(), "right", state.hiddenRows),
		);
	const sortDialog = q<HTMLDialogElement>("#sort-dialog");
	const sortForm = q<HTMLFormElement>("#sort-form");
	const sortHeaders = q<HTMLInputElement>("#sort-headers");
	q("#sort-cancel").onclick = () => sortDialog.close();
	for (const [id, direction] of [
		["#sort-asc", "ascending"],
		["#sort-desc", "descending"],
	] as const) {
		const button = q<HTMLButtonElement>(id);
		button.setAttribute("aria-haspopup", "dialog");
		button.onclick = () => {
			if (!editable()) return;
			commitCell();
			commitFormula();
			const source = sheet();
			const selected = bounds();
			const range = sortBounds(source, selected);
			if (range.rowStart >= range.rowEnd) return;
			const address = workbookRangeText(range);
			q("#sort-title").textContent = button.title;
			q("#sort-source").textContent =
				`${address} · ${germanCopy("Column", "Spalte")} ${columnLabel(selected.columnStart)}`;
			const sortColumn = selected.columnStart;
			const dateColumn = source.columns[sortColumn]?.dateValidation;
			sortHeaders.disabled = Boolean(
				dateColumn && isDateColumnHeader(source, range.rowStart, sortColumn),
			);
			sortHeaders.checked = dateColumn
				? sortHeaders.disabled
				: sortHasHeaders(source, range);
			sortForm.onsubmit = (event) => {
				event.preventDefault();
				sortDialog.close();
				if (!editable()) return;
				const current = sheet();
				if (
					current.id !== source.id ||
					workbookRangeText(sortBounds(current, selected)) !== address
				) {
					note(
						germanCopy(
							"The sort range changed. Select the data and try again.",
							"Der Sortierbereich hat sich geändert. Wähle die Daten erneut aus.",
						),
						true,
					);
					return;
				}
				workbook((w) =>
					sortRange(
						w,
						source.id,
						selected,
						selected.columnStart,
						direction,
						sortHeaders.checked,
					),
				);
				table.focus({ preventScroll: true });
			};
			sortDialog.showModal();
		};
	}
	return { format, clear, switchTab };
}
