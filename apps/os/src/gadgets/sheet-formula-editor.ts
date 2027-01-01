import type {
	OsWorkbookCellFormat,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	allowsSheetInput,
	choicesAt,
	SHEET_CHOICE_ERROR,
} from "@tedix/api-contract/utils/sheet-choice-lists";
import { typedCell } from "@tedix/api-contract/utils/typed-amount";
import { cellLabel, functionGroups } from "../lib/sheet-grid";
import { closeFormula, totalFormat } from "../lib/workbook-table";
import {
	FUNCTION_HELP,
	callAt,
	signatureArguments,
	cycleReference,
	functionSuggestions,
	referenceSlot,
} from "../lib/formula-assist";
import type { Coordinate, Bounds } from "../lib/sheet-grid";
import type { SheetState } from "./sheet-state";

interface FormulaEditorContext {
	state: Pick<
		SheetState,
		| "draft"
		| "numberContext"
		| "selection"
		| "editing"
		| "tabBounds"
		| "tabStartColumn"
		| "formulaDirty"
		| "picking"
	>;
	root: HTMLElement;
	table: HTMLTableElement;
	formula: HTMLInputElement;
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	editable: () => boolean;
	note: (value: string, error?: boolean, time?: number) => void;
	retainSoon: () => void;
	syncRetainedDraft: () => void;
	edit: (change: () => void) => void;
	put: (
		row: number,
		column: number,
		input: string,
		format?: OsWorkbookCellFormat,
	) => void;
	cellAt: (row: number, column: number) => Element | undefined;
	syncChrome: () => void;
	selectionChanged: (rebuildGrid?: boolean) => void;
	choose: (row: number, column: number, extend?: boolean) => void;
	reveal: (point?: Coordinate) => void;
	popover: (
		at: HTMLElement | { x: number; y: number },
		label: string,
		role: string,
		fill: (panel: HTMLElement, close: () => void) => void,
	) => void;
	external: () => void;
	pasteTable: (text: string) => void;
	save: (now?: boolean) => Promise<void>;
}

export function createSheetFormulaEditor(ctx: FormulaEditorContext) {
	const {
		state,
		root,
		table,
		formula,
		sheet,
		bounds,
		put,
		cellAt,
		syncChrome,
		selectionChanged,
		choose,
		reveal,
	} = ctx;
	// ---- Formula help: suggestions, argument hints, clicked cells, F4 ----
	const help = document.createElement("div");
	help.className = "formula-help";
	help.setAttribute("role", "listbox");
	help.setAttribute("aria-label", "Formula help");
	help.hidden = true;
	help.addEventListener("mousedown", (event) => event.preventDefault());
	root.append(help);
	let helpFor: HTMLInputElement | undefined,
		helpPick = 0,
		helpNames: string[] = [],
		helpStart = 0;
	/** Put `next` in the input with the caret at `caret`, as if typed. */
	function typeInto(input: HTMLInputElement, next: string, caret: number) {
		input.value = next;
		input.setSelectionRange(caret, caret);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	}
	function closeHelp() {
		help.hidden = true;
		helpNames = [];
		helpFor = undefined;
	}
	/** Show what fits the caret: matching functions, or the current call's arguments. */
	function showHelp(input: HTMLInputElement) {
		const caret = input.selectionStart ?? input.value.length;
		const found = functionSuggestions(input.value, caret);
		help.replaceChildren();
		helpFor = input;
		if (found) {
			helpNames = found.names;
			helpStart = found.start;
			helpPick = Math.min(helpPick, helpNames.length - 1);
			help.setAttribute("role", "listbox");
			helpNames.forEach((name, index) => {
				const option = document.createElement("button");
				option.type = "button";
				option.setAttribute("role", "option");
				option.setAttribute("aria-selected", String(index === helpPick));
				option.innerHTML = `<span></span><small></small>`;
				option.firstElementChild!.textContent = name;
				option.lastElementChild!.textContent = FUNCTION_HELP[name]!.about;
				option.onclick = () => chooseHelp(index);
				help.append(option);
			});
		} else {
			helpNames = [];
			helpPick = 0;
			const call = callAt(input.value, caret);
			if (!call) return closeHelp();
			const { signature: text, about } = FUNCTION_HELP[call.name]!;
			const args = signatureArguments(text);
			const signature = document.createElement("div");
			signature.className = "sig";
			signature.setAttribute("role", "note");
			signature.append(`${call.name}(`);
			// The argument being written; past the last, the last stays marked.
			const current = Math.min(call.argument, args.length - 1);
			args.forEach((arg, index) => {
				if (index) signature.append(", ");
				if (index === current) {
					const mark = document.createElement("span");
					mark.className = "current";
					mark.textContent = arg;
					signature.append(mark);
				} else signature.append(arg);
			});
			signature.append(")");
			const line = document.createElement("small");
			line.textContent = about;
			line.style.display = "block";
			signature.append(line);
			help.setAttribute("role", "tooltip");
			help.append(signature);
		}
		help.hidden = false;
		const box = input.getBoundingClientRect();
		help.style.left = `${Math.max(8, Math.min(box.left, innerWidth - help.offsetWidth - 8))}px`;
		help.style.top = `${box.bottom + 4}px`;
	}
	function chooseHelp(index: number) {
		const input = helpFor;
		const name = helpNames[index];
		if (!input || !name) return;
		const caret = input.selectionStart ?? input.value.length;
		const next =
			input.value.slice(0, helpStart) + name + "()" + input.value.slice(caret);
		typeInto(input, next, helpStart + name.length + 1);
		input.focus();
		showHelp(input);
	}
	/** Cycle the $ form of the reference at the caret: A1 → $A$1 → A$1 → $A1 → A1. */
	function lockReference(input?: HTMLInputElement) {
		if (!input || !input.value.startsWith("="))
			return ctx.note("Choose a cell reference first");
		const caret = input.selectionStart ?? input.value.length;
		const next = cycleReference(input.value, caret);
		if (!next) return ctx.note("Put the caret inside a cell reference");
		typeInto(input, next.text, next.caret);
		input.focus();
	}
	/** The formula being written, in the cell or the formula bar, if any. */
	const formulaInput = () =>
		state.editing ??
		(document.activeElement === formula
			? (formula as HTMLInputElement)
			: undefined);
	/** Put a function in the formula being written, or start one in the active cell. */
	function insertFunction(name: string) {
		const input = formulaInput();
		if (input && input.value.startsWith("=")) {
			const start = input.selectionStart ?? input.value.length,
				end = input.selectionEnd ?? start;
			typeInto(
				input,
				input.value.slice(0, start) + name + "()" + input.value.slice(end),
				start + name.length + 1,
			);
			input.focus();
			return;
		}
		if (!ctx.editable()) return;
		startEdit(`=${name}()`);
		const cell = state.editing as HTMLInputElement | undefined;
		cell?.setSelectionRange(name.length + 2, name.length + 2);
	}
	/** The Insert function menu: groups to open, a search box, Enter for the first match. */
	function openFunctionMenu(owner: HTMLElement) {
		ctx.popover(owner, "Insert function", "dialog", (panel, close) => {
			panel.classList.add("fn-menu");
			const search = document.createElement("input");
			search.type = "search";
			search.placeholder = "Search functions";
			search.setAttribute("aria-label", "Search functions");
			panel.append(search);
			const groups = functionGroups(Object.keys(FUNCTION_HELP)).map(
				({ name, functions }, index) => {
					const group = document.createElement("section");
					group.className = "fn-group";
					const head = document.createElement("button");
					head.type = "button";
					head.className = "fn-head";
					head.innerHTML =
						'<span></span><small></small><i aria-hidden="true">›</i>';
					head.children[0]!.textContent = name;
					head.children[1]!.textContent = String(functions.length);
					const items = functions.map((fn) => {
						const item = document.createElement("button");
						item.type = "button";
						item.className = "fn-item";
						item.innerHTML = "<span></span><small></small>";
						item.children[0]!.textContent = fn;
						item.children[1]!.textContent = FUNCTION_HELP[
							fn
						]!.signature.replace(/^[^(]*/, "").slice(0, 26);
						item.onclick = () => {
							close();
							insertFunction(fn);
						};
						return { fn, item };
					});
					const list = document.createElement("div");
					list.className = "fn-items";
					list.append(...items.map(({ item }) => item));
					const toggle = (open: boolean) => {
						group.classList.toggle("open", open);
						head.setAttribute("aria-expanded", String(open));
					};
					head.onclick = () => {
						if (!search.value.trim()) toggle(!group.classList.contains("open"));
					};
					toggle(index === 0);
					group.append(head, list);
					panel.append(group);
					return { group, toggle, items, first: index === 0 };
				},
			);
			const empty = document.createElement("div");
			empty.className = "fn-empty";
			empty.textContent = "No functions found";
			empty.hidden = true;
			panel.append(empty);
			search.oninput = () => {
				const query = search.value.trim().toUpperCase();
				let found = 0;
				for (const { group, toggle, items, first } of groups) {
					let shown = 0;
					for (const { fn, item } of items) {
						const match = !query || fn.includes(query);
						item.hidden = !match;
						if (match) shown++;
					}
					group.hidden = !shown;
					toggle(query ? true : first);
					found += shown;
				}
				empty.hidden = !!found;
			};
			search.onkeydown = (event) => {
				event.stopPropagation();
				if (event.key !== "Enter" || !search.value.trim()) return;
				event.preventDefault();
				const first = groups
					.flatMap(({ items }) => items)
					.find(({ item }) => !item.hidden);
				if (first) {
					close();
					insertFunction(first.fn);
				}
			};
			requestAnimationFrame(() => search.focus());
		});
	}
	const refMarks: Element[] = [];
	/** Outline every range the formula being written refers to on this sheet. */
	function markReferences(text: string) {
		for (const cell of refMarks.splice(0)) cell.classList.remove("ref-range");
		if (!text.startsWith("=")) return;
		const pattern =
			/(?:'[^']+'!|[A-Za-z0-9_]+!)?\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?/g;
		const index = (letters: string) =>
			[...letters.toUpperCase()].reduce(
				(sum, char) => sum * 26 + char.charCodeAt(0) - 64,
				0,
			) - 1;
		for (const match of text.matchAll(pattern)) {
			// References to other sheets are not on this grid.
			if (match[0].includes("!")) continue;
			const [, c1 = "", r1 = "", c2 = c1, r2 = r1] = match;
			const top = Math.min(Number(r1), Number(r2)) - 1,
				bottom = Math.max(Number(r1), Number(r2)) - 1,
				left = Math.min(index(c1), index(c2)),
				right = Math.max(index(c1), index(c2));
			if (bottom - top > 500 || right - left > 100) continue;
			for (let row = top; row <= bottom; row++)
				for (let column = left; column <= right; column++) {
					const cell = cellAt(row, column);
					if (cell) {
						cell.classList.add("ref-range");
						refMarks.push(cell);
					}
				}
		}
	}
	/** Give a formula input suggestions and argument hints. */
	function assist(input: HTMLInputElement) {
		const refresh = () => {
			if (input.value.startsWith("=") && document.activeElement === input)
				showHelp(input);
			else if (helpFor === input) closeHelp();
			markReferences(document.activeElement === input ? input.value : "");
		};
		input.addEventListener("input", refresh);
		input.addEventListener("click", refresh);
		input.addEventListener("keyup", (event) => {
			if (event.key.startsWith("Arrow") && !helpNames.length) refresh();
		});
		input.addEventListener("blur", () => {
			if (helpFor === input) closeHelp();
			markReferences("");
		});
		// Runs before the input's own keys, so a picked suggestion is not also
		// taken as Enter or Tab.
		input.addEventListener(
			"keydown",
			(event) => {
				if (event.isComposing) return;
				if (
					(event.ctrlKey || event.metaKey) &&
					event.shiftKey &&
					event.key.toLowerCase() === "l"
				) {
					event.preventDefault();
					event.stopImmediatePropagation();
					lockReference(input);
					return;
				}
				if (!helpNames.length || helpFor !== input) return;
				const stop = () => {
					event.preventDefault();
					event.stopImmediatePropagation();
				};
				if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					stop();
					helpPick =
						(helpPick +
							(event.key === "ArrowDown" ? 1 : helpNames.length - 1)) %
						helpNames.length;
					showHelp(input);
				} else if (event.key === "Enter" || event.key === "Tab") {
					stop();
					chooseHelp(helpPick);
				} else if (event.key === "Escape") {
					stop();
					closeHelp();
				}
			},
			true,
		);
	}
	/**
	 * The formula being written that a click on a cell adds to, and where its
	 * reference goes; undefined when a click should just select the cell.
	 */
	function pickTarget() {
		const input =
			state.editing ??
			(document.activeElement === formula
				? (formula as HTMLInputElement)
				: undefined);
		if (!input || !input.value.startsWith("=")) return undefined;
		const caret = input.selectionStart ?? input.value.length;
		const slot = referenceSlot(input.value, caret);
		return slot ? { input, slot } : undefined;
	}

	const pickMarks: Element[] = [];
	/** Write the picked cell or range into the formula and outline it. */
	function placePick(focus: { row: number; column: number }) {
		if (!state.picking) return;
		const { input, start, anchor, end } = state.picking;
		const range =
			focus.row === anchor.row && focus.column === anchor.column
				? cellLabel(anchor)
				: `${cellLabel({ row: Math.min(anchor.row, focus.row), column: Math.min(anchor.column, focus.column) })}:${cellLabel({ row: Math.max(anchor.row, focus.row), column: Math.max(anchor.column, focus.column) })}`;
		const next = input.value.slice(0, start) + range + input.value.slice(end);
		state.picking.end = start + range.length;
		typeInto(input, next, state.picking.end);
		for (const cell of pickMarks.splice(0)) cell.classList.remove("picking");
		for (
			let row = Math.min(anchor.row, focus.row);
			row <= Math.max(anchor.row, focus.row);
			row++
		)
			for (
				let column = Math.min(anchor.column, focus.column);
				column <= Math.max(anchor.column, focus.column);
				column++
			) {
				const cell = cellAt(row, column);
				if (cell) {
					cell.classList.add("picking");
					pickMarks.push(cell);
				}
			}
	}
	function clearPickMarks() {
		for (const cell of pickMarks.splice(0)) cell.classList.remove("picking");
	}
	/** A copied table fills cells, also where only a text field can paste, as on a phone. */
	function bindTablePaste(input: HTMLInputElement) {
		input.addEventListener("paste", (event) => {
			const text = event.clipboardData?.getData("text/plain") ?? "";
			const { row, column } = state.selection.focus;
			const untouched =
				input.value === (sheet().rows[row]?.[column]?.input ?? "") ||
				input.selectionEnd! - input.selectionStart! === input.value.length;
			if (!untouched || !/[\t\n]/.test(text.trimEnd())) return;
			event.preventDefault();
			if (state.editing === input) {
				state.editing = undefined;
				input.remove();
			}
			state.formulaDirty = false;
			ctx.pasteTable(text);
			table.focus({ preventScroll: true });
		});
	}
	function startEdit(initial?: string) {
		if (!ctx.editable()) return;
		const point = state.selection.focus;
		reveal();
		const cell = cellAt(point.row, point.column);
		if (!cell) return;
		const input = document.createElement("input");
		input.className = "cell-edit";
		input.setAttribute("aria-label", "Edit " + cellLabel(point));
		input.value =
			initial ?? sheet().rows[point.row]?.[point.column]?.input ?? "";
		input.maxLength = 8192;
		// Typed over the cell, an arrow leaves it, as in other sheets. In text
		// the person opened or clicked into, it moves the cursor.
		let typedOver = initial !== undefined;
		state.editing = input;
		cell.append(input);
		assist(input);
		input.oninput = () => {
			formula.value = input.value;
			ctx.retainSoon();
		};
		input.onkeydown = (event) => {
			if (event.isComposing) return;
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				state.editing = undefined;
				input.remove();
				syncChrome();
				table.focus({ preventScroll: true });
				ctx.syncRetainedDraft();
				ctx.external();
			} else if (
				(event.ctrlKey || event.metaKey) &&
				event.key.toLowerCase() === "s"
			) {
				event.preventDefault();
				event.stopPropagation();
				void ctx.save(true);
			} else if (event.key === "Enter" || event.key === "Tab") {
				event.preventDefault();
				event.stopPropagation();
				commitCell();
				advance(
					event.key === "Tab" ? "horizontal" : "vertical",
					event.shiftKey ? -1 : 1,
				);
			} else if (
				typedOver &&
				/^Arrow(Up|Down|Left|Right)$/.test(event.key) &&
				!(event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) &&
				!input.value.startsWith("=")
			) {
				event.preventDefault();
				event.stopPropagation();
				commitCell();
				const step = /Up|Left/.test(event.key) ? -1 : 1;
				const across = /Left|Right/.test(event.key);
				choose(
					point.row + (across ? 0 : step),
					point.column + (across ? step : 0),
				);
				reveal();
				table.focus({ preventScroll: true });
			}
		};
		bindTablePaste(input);
		input.onpointerdown = () => {
			typedOver = false;
		};
		input.onblur = () => commitCell();
		input.focus();
		if (initial !== undefined) ctx.retainSoon();
		if (initial === undefined)
			input.setSelectionRange(input.value.length, input.value.length);
	}
	function commitInput({ row, column }: Coordinate, value: string) {
		const current = sheet();
		if (value === (current.rows[row]?.[column]?.input ?? "")) {
			syncChrome();
			ctx.syncRetainedDraft();
			return;
		}
		if (!allowsSheetInput(current, row, column, value)) {
			syncChrome();
			ctx.syncRetainedDraft();
			ctx.note(SHEET_CHOICE_ERROR, true);
			return;
		}
		if (choicesAt(current, row, column)) {
			ctx.edit(() => put(row, column, value));
			return;
		}
		const format = current.rows[row]?.[column]?.format;
		const formula =
			format?.numberFormat === "text" ? value : closeFormula(value);
		const typed = formula.startsWith("=")
			? {
					input: formula,
					format: totalFormat(
						current,
						formula,
						format,
						state.draft?.workbook?.sheets,
					),
				}
			: typedCell(value, format, state.numberContext);
		ctx.edit(() => put(row, column, typed.input, typed.format));
	}
	function commitCell() {
		if (!state.editing) return;
		const input = state.editing,
			value = input.value,
			point = { ...state.selection.focus };
		state.editing = undefined;
		input.remove();
		commitInput(point, value);
	}
	function advance(axis: "horizontal" | "vertical", direction: 1 | -1) {
		const b = bounds();
		if (b.rowStart !== b.rowEnd || b.columnStart !== b.columnEnd) {
			state.tabBounds = b;
			let { row, column } = state.selection.focus;
			if (axis === "horizontal") {
				column += direction;
				if (column > b.columnEnd) {
					column = b.columnStart;
					row = row + 1 > b.rowEnd ? b.rowStart : row + 1;
				} else if (column < b.columnStart) {
					column = b.columnEnd;
					row = row - 1 < b.rowStart ? b.rowEnd : row - 1;
				}
			} else {
				row += direction;
				if (row > b.rowEnd) {
					row = b.rowStart;
					column = column + 1 > b.columnEnd ? b.columnStart : column + 1;
				} else if (row < b.rowStart) {
					row = b.rowEnd;
					column = column - 1 < b.columnStart ? b.columnEnd : column - 1;
				}
			}
			state.selection.focus = { row, column };
			selectionChanged();
		} else {
			const p = state.selection.focus;
			// Enter after tabbing across a record starts the next record in its first column.
			const start = state.tabStartColumn ?? p.column;
			choose(
				p.row + (axis === "vertical" ? direction : 0),
				axis === "horizontal" ? p.column + direction : start,
			);
			if (axis === "horizontal") state.tabStartColumn = start;
		}
		reveal();
		table.focus({ preventScroll: true });
	}

	function commitFormula() {
		if (!state.formulaDirty || !ctx.editable()) return;
		const p = state.selection.focus,
			value = formula.value;
		state.formulaDirty = false;
		commitInput(p, value);
	}

	function bindFormulaBar() {
		formula.maxLength = 8192;
		assist(formula);
		bindTablePaste(formula);
		const fx = root.querySelector<HTMLElement>("#fx")!;
		const lock = root.querySelector<HTMLElement>("#lock-ref")!;
		fx.addEventListener("mousedown", (event) => event.preventDefault());
		lock.addEventListener("mousedown", (event) => event.preventDefault());
		fx.onclick = () =>
			openFunctionMenu(fx.getClientRects().length ? fx : formula);
		lock.onclick = () => lockReference(formulaInput());
		formula.oninput = () => {
			if (!ctx.editable()) return;
			state.formulaDirty = true;
			ctx.retainSoon();
		};
		formula.onchange = commitFormula;
	}

	return {
		bindFormulaBar,
		pickTarget,
		placePick,
		clearPickMarks,
		startEdit,
		commitCell,
		commitInput,
		advance,
		commitFormula,
	};
}
