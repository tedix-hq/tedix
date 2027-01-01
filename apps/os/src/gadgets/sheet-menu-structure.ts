import {
	validWorkbookLink,
	workbookCellLink,
} from "@tedix/api-contract/utils/workbook-links";
import type { OsWorkbook } from "@tedix/api-contract/schemas/os-output-workbook";
import { editSheetVisibility } from "@tedix/api-contract/utils/workbook-visibility";
import { checkColumnDate } from "@tedix/api-contract/utils/workbook-dates";
import {
	choicesAt,
	choicesFitExcel,
	editChoiceLists,
} from "@tedix/api-contract/utils/sheet-choice-lists";
import {
	OS_SHEET_MAX_COLUMNS as MAX_COLUMNS,
	OS_SHEET_MAX_ROWS as MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	deleteColumns,
	deleteRows,
	freezePanes,
	insertColumns,
	insertRows,
	resizeColumn,
} from "../lib/workbook-rows-columns";
import {
	deleteSheet,
	duplicateSheet,
	moveSheet,
	renameSheet,
	sheetHasDates,
} from "../lib/workbook-sheets";
import { columnLabel } from "../lib/sheet-grid";
import { sortHasHeaders } from "../lib/workbook-sort-fill";
import type { MenusContext } from "./sheet-menu-context";

export function createSheetStructureActions(ctx: MenusContext) {
	const {
		state,
		bridge,
		q,
		grid,
		table,
		sheet,
		bounds,
		blankColumn,
		rowHeight,
		columnWidth,
		renameColumn,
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
			table.focus({ preventScroll: true });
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
				table.focus({ preventScroll: true });
			}
		};
		input.focus();
		input.select();
	}
	q("#command-cancel").onclick = () => {
		q(".command").hidden = true;
		table.focus({ preventScroll: true });
	};

	const duplicateDialog = q<HTMLDialogElement>("#duplicate-dialog");
	const duplicateForm = q<HTMLFormElement>("#duplicate-form");
	const advanceDates = q<HTMLInputElement>("#duplicate-dates");
	const keepFirstRow = q<HTMLInputElement>("#duplicate-headers");
	const columnsToClear = q("#duplicate-column-list");
	const dateDetail = q("#duplicate-date-detail");
	q("#duplicate-cancel").onclick = () => duplicateDialog.close();
	duplicateDialog.onclose = () => table.focus({ preventScroll: true });
	advanceDates.onchange = () => {
		dateDetail.hidden = !advanceDates.checked;
	};

	function copyActiveSheet() {
		ctx.commitFormula();
		const source = sheet();
		if (state.draft!.workbook!.sheets.length >= 32) {
			ctx.note("A workbook can hold up to 32 sheets.", true);
			return;
		}
		if (!sheetHasDates(source)) {
			ctx.workbook((w) => duplicateSheet(w, source.id));
			return;
		}
		advanceDates.checked = false;
		dateDetail.hidden = true;
		keepFirstRow.checked =
			source.columns.some(
				(column) => column.dateValidation === "afterHeader",
			) ||
			source.filter?.row === 0 ||
			sortHasHeaders(source, {
				rowStart: 0,
				rowEnd: source.rows.length - 1,
				columnStart: 0,
				columnEnd: source.columns.length - 1,
			});
		columnsToClear.replaceChildren(
			...source.columns.map((column, index) => {
				const label = document.createElement("label");
				const checkbox = document.createElement("input");
				checkbox.type = "checkbox";
				checkbox.value = column.id;
				const letter = columnLabel(index);
				const heading = keepFirstRow.checked
					? source.rows[0]?.[index]?.value
					: null;
				const title =
					typeof heading === "string" && heading.trim()
						? heading
						: column.label;
				label.append(
					checkbox,
					title === letter ? letter : `${letter} — ${title}`,
				);
				return label;
			}),
		);
		duplicateForm.onsubmit = (event) => {
			event.preventDefault();
			duplicateDialog.close();
			if (!ctx.editable()) return;
			if (state.draft!.workbook!.sheets.length >= 32) {
				ctx.note("A workbook can hold up to 32 sheets.", true);
				return;
			}
			const clearColumns = new Set(
				[
					...columnsToClear.querySelectorAll<HTMLInputElement>("input:checked"),
				].map((input) => input.value),
			);
			ctx.workbook((w) =>
				duplicateSheet(w, source.id, undefined, {
					advanceDates: advanceDates.checked,
					clearColumns,
					keepFirstRow: keepFirstRow.checked,
				}),
			);
		};
		duplicateDialog.showModal();
	}

	function structure(action: string) {
		ctx.commitCell();
		if (!ctx.editable()) return;
		const s = sheet(),
			b = bounds(),
			id = s.id,
			countRows = b.rowEnd - b.rowStart + 1,
			countCols = b.columnEnd - b.columnStart + 1;
		let rows = s.rows.length;
		let columns = s.columns.length;
		for (const { range } of s.choiceLists ?? []) {
			rows = Math.max(rows, range.rowEnd + 1);
			columns = Math.max(columns, range.columnEnd + 1);
		}
		const apply = (change: (w: OsWorkbook) => OsWorkbook) =>
			ctx.workbook(change);
		if (action.startsWith("show-sheet:")) {
			apply((w) =>
				editSheetVisibility(w, {
					axis: "sheet",
					sheetId: action.slice(11),
					hidden: false,
				}),
			);
			return;
		}
		const lastVisible =
			state.draft!.workbook!.sheets.filter((item) => !item.hidden).length <= 1;
		switch (action) {
			case "date-column-all":
			case "date-column-header":
			case "date-column-remove": {
				const { column } = state.selection.focus;
				ctx.edit(() => {
					while (s.columns.length <= column)
						s.columns.push(blankColumn(s.columns.length));
					const target = s.columns[column]!;
					if (action === "date-column-remove") delete target.dateValidation;
					else
						target.dateValidation =
							action === "date-column-all" ? "allRows" : "afterHeader";
				});
				break;
			}
			case "date-use-0":
			case "date-use-1": {
				const { row, column } = state.selection.focus;
				const date = checkColumnDate(s, row, column, s.rows[row]?.[column]);
				const iso =
					date?.kind === "ambiguous"
						? date.choices[Number(action.at(-1))]
						: undefined;
				if (iso) ctx.edit(() => ctx.put(row, column, iso));
				break;
			}
			case "hide-sheet":
				if (lastVisible)
					ctx.note("At least one sheet must stay visible.", true);
				else
					apply((w) =>
						editSheetVisibility(w, {
							axis: "sheet",
							sheetId: id,
							hidden: true,
						}),
					);
				break;
			case "hide-row":
			case "show-row":
				apply((w) =>
					editSheetVisibility(w, {
						axis: "row",
						sheetId: id,
						hidden: action === "hide-row",
						start: action === "hide-row" ? b.rowStart : 0,
						end: action === "hide-row" ? b.rowEnd : MAX_ROWS - 1,
					}),
				);
				break;
			case "hide-column":
			case "show-column":
				apply((w) =>
					editSheetVisibility(w, {
						axis: "column",
						sheetId: id,
						hidden: action === "hide-column",
						start: action === "hide-column" ? b.columnStart : 0,
						end: action === "hide-column" ? b.columnEnd : MAX_COLUMNS - 1,
					}),
				);
				break;
			case "set-link":
			case "remove-link": {
				const { row, column } = state.selection.focus;
				const setLink = (link: string | null) => {
					if (sheet().id !== id) return;
					ctx.edit(() => {
						ctx.ensure(row, column);
						const cells = sheet().rows[row]!;
						const cell = cells[column];
						cells[column] = {
							...cell,
							input: cell?.input || link || "",
							value: cell?.value ?? link,
							link,
						};
					});
				};
				if (action === "remove-link") setLink(null);
				else
					command(
						"Link address",
						workbookCellLink(s.rows[row]?.[column]) ?? "",
						(value) => {
							const link = validWorkbookLink(value.trim());
							if (link) setLink(link);
							else
								ctx.note(
									"Enter an http, https or mailto address, or a cell location like #A1.",
									true,
								);
						},
					);
				break;
			}
			case "choice-list":
			case "choice-list-remove": {
				const setList = (choices: string[] | null) => {
					ctx.edit(() => {
						const target = state.draft!.workbook!.sheets.find(
							(item) => item.id === id,
						);
						if (target) {
							target.choiceLists = editChoiceLists(target.choiceLists ?? [], {
								range: b,
								choices,
							});
							if (!target.choiceLists.length) delete target.choiceLists;
						}
					});
				};
				if (action === "choice-list-remove") setList(null);
				else
					command(
						"Choices, separated by commas",
						choicesAt(s, b.rowStart, b.columnStart)?.join(", ") ?? "",
						(value) => {
							const choices = [
								...new Set(value.split(",").map((choice) => choice.trim())),
							];
							if (choicesFitExcel(choices)) setList(choices);
							else
								ctx.note(
									"Enter 1 to 100 choices without quotes or formulas, using at most 255 characters including commas.",
									true,
								);
						},
					);
				break;
			}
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
								columns: [blankColumn(0)],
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
				copyActiveSheet();
				break;
			case "delete-sheet":
				if (lastVisible) {
					ctx.note("At least one sheet must stay visible.", true);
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
				if (rows + countRows > MAX_ROWS) {
					ctx.note(
						`A sheet can hold up to ${bridge.format.count(MAX_ROWS)} rows.`,
						true,
					);
					return;
				}
				apply((w) => insertRows(w, id, Math.min(b.rowStart, rows), countRows));
				break;
			case "delete-row":
				apply((w) => deleteRows(w, id, b.rowStart, countRows));
				break;
			case "insert-column":
				if (columns + countCols > MAX_COLUMNS) {
					ctx.note(`A sheet can hold up to ${MAX_COLUMNS} columns.`, true);
					return;
				}
				apply((w) =>
					insertColumns(w, id, Math.min(b.columnStart, columns), countCols),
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
							if (!isRowHeight)
								return resizeColumn(w, id, b.columnStart, size, b.columnEnd);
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

	return { command, structure };
}
