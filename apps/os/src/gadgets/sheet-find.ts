import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { invisibleRows } from "@tedix/api-contract/utils/workbook-filter";
import {
	OS_SHEET_CELL_MAX_LENGTH,
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import { parseRangeLabel, rangeLabel, selectedBounds } from "../lib/sheet-grid";
import type { Coordinate } from "../lib/sheet-grid";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import type { SheetState } from "./sheet-state";

interface FindContext {
	state: Pick<
		SheetState,
		| "draft"
		| "numberContext"
		| "loaded"
		| "selection"
		| "tabBounds"
		| "slots"
		| "hiddenRows"
		| "findHits"
		| "findCurrent"
	>;
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	table: HTMLTableElement;
	sheet: () => OsWorkbookSheet;
	dimensions: () => { rows: number; columns: number };
	rowEls: Map<number, HTMLTableRowElement>;
	selectionChanged: (rebuildGrid?: boolean) => void;
	reveal: (point?: Coordinate) => void;
	switchTab: (id: string) => void;
	editable: () => boolean;
	edit: (change: () => void) => void;
	put: (row: number, column: number, input: string) => void;
	popover: (
		at: HTMLElement | { x: number; y: number },
		label: string,
		role: string,
		fill: (panel: HTMLElement, close: () => void) => void,
	) => void;
}

export function createSheetFind(ctx: FindContext) {
	const {
		state,
		q,
		table,
		sheet,
		dimensions,
		rowEls,
		selectionChanged,
		reveal,
		switchTab,
	} = ctx;
	// ---- Find: searches what cells show and hold, on this sheet or all ----
	const findBar = q(".find"),
		findInput = q<HTMLInputElement>("#find-value"),
		findCount = q("#find-count"),
		findOptions = q<HTMLButtonElement>("#find-options");
	const replacePanel = q("#find-replace"),
		replaceToggle = q<HTMLButtonElement>("#find-replace-toggle"),
		replaceInput = q<HTMLInputElement>("#find-replacement"),
		rangeInput = q<HTMLInputElement>("#find-range"),
		replaceOne = q<HTMLButtonElement>("#find-replace-one"),
		replaceAll = q<HTMLButtonElement>("#find-replace-all"),
		replaceStatus = q("#find-replace-status");
	const findState = {
		matchCase: false,
		wholeCell: false,
		formulas: false,
		allSheets: false,
	};
	let matches: Array<{ sheet: string; row: number; column: number }> = [],
		matchAt = -1,
		filteredMatches = 0;
	let openingRange: {
		label: string;
		sheetId: string;
		outputId?: string;
	} | null = null;
	let replaceTarget: { sheetId: string; outputId: string | undefined } | null =
		null;
	let invalidRange = false;

	function replacementPattern(flags = "") {
		const literal = findInput.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const pattern = findState.wholeCell ? `^${literal}(?![\\s\\S])` : literal;
		return new RegExp(pattern, `${findState.matchCase ? "" : "i"}u${flags}`);
	}

	function findTest() {
		const query = findState.matchCase
			? findInput.value
			: findInput.value.toLocaleLowerCase();
		return (text: string) => {
			const value = findState.matchCase ? text : text.toLocaleLowerCase();
			return findState.wholeCell ? value === query : value.includes(query);
		};
	}
	/** Every match in reading order: sheet order, then rows, then columns. */
	function collectMatches() {
		const query = findInput.value;
		matches = [];
		filteredMatches = 0;
		const range = replaceTarget && rangeInput.value.trim();
		const parsed = range
			? parseRangeLabel(range, OS_SHEET_MAX_ROWS, OS_SHEET_MAX_COLUMNS)
			: null;
		invalidRange = Boolean(range && !parsed);
		rangeInput.setAttribute("aria-invalid", String(invalidRange));
		if (invalidRange) return;
		const bounds = parsed ? selectedBounds(parsed) : null;
		if (query && state.draft?.workbook) {
			const test = findTest();
			const replacePattern = replaceTarget ? replacementPattern() : null;
			const sheets =
				!replaceTarget && findState.allSheets
					? state.draft.workbook.sheets
					: state.draft.workbook.sheets.filter(
							(item) => item.id === sheet().id,
						);
			for (const item of sheets) {
				if (item.hidden) continue;
				const hidden =
					item.id === sheet().id ? state.hiddenRows : invisibleRows(item);
				const hiddenColumns = new Set(item.hiddenColumns);
				const manualRows = new Set(item.hiddenRows);
				item.rows.forEach((line, row) =>
					line?.forEach((cell, column) => {
						if (!cell || hiddenColumns.has(column) || manualRows.has(row))
							return;
						if (
							bounds &&
							(row < bounds.rowStart ||
								row > bounds.rowEnd ||
								column < bounds.columnStart ||
								column > bounds.columnEnd)
						)
							return;
						const input = cell.input ?? "";
						const formula = input.startsWith("=");
						const hit = replacePattern
							? !formula && replacePattern.test(input)
							: test(
									formatWorkbookNumber(
										cell,
										state.numberContext,
										Boolean(item.pivot),
									),
								) ||
								(!formula && test(input)) ||
								(formula && findState.formulas && test(input));
						if (!hit) return;
						if (hidden.has(row)) filteredMatches++;
						else matches.push({ sheet: item.id, row, column });
					}),
				);
			}
		}
	}
	function search(fromStart = false) {
		replaceStatus.textContent = "";
		collectMatches();
		// Typing goes to the first match at or after the active cell.
		const here = state.selection.focus;
		const next = fromStart
			? 0
			: matches.findIndex(
					(match) =>
						(match.sheet === sheet().id &&
							(match.row > here.row ||
								(match.row === here.row && match.column >= here.column))) ||
						(!replaceTarget &&
							findState.allSheets &&
							state.draft!.workbook!.sheets.findIndex(
								(item) => item.id === match.sheet,
							) >
								state.draft!.workbook!.sheets.findIndex(
									(item) => item.id === sheet().id,
								)),
				);
		matchAt = -1;
		if (matches.length) showMatch(0, next < 0 ? 0 : next);
		else {
			countFind();
			paintFind();
		}
	}
	function countFind() {
		const query = findInput.value;
		replaceOne.disabled = !ctx.editable() || !matches[matchAt];
		replaceAll.disabled = !ctx.editable() || !matches.length;
		findCount.removeAttribute("data-bad");
		findCount.title =
			filteredMatches === 0
				? ""
				: matches.length
					? `${filteredMatches} more ${filteredMatches === 1 ? "match is" : "matches are"} in rows hidden by a filter`
					: `${filteredMatches} ${filteredMatches === 1 ? "result is" : "results are"} in rows hidden by a filter`;
		if (invalidRange) {
			findCount.textContent = "Enter a valid range (e.g. A1:C10)";
			findCount.setAttribute("data-bad", "");
		} else if (!query) findCount.textContent = "";
		else if (!matches.length) {
			findCount.textContent = filteredMatches
				? "Hidden by filter"
				: "Nothing found";
			findCount.setAttribute("data-bad", "");
		} else
			findCount.textContent =
				matchAt >= 0
					? `${matchAt + 1} of ${matches.length}`
					: `${matches.length} found`;
	}
	/** Tint the matches on the sheet in view; the current one more strongly. */
	function paintFind() {
		state.findHits = new Set(
			findBar.hidden
				? []
				: matches
						.filter((match) => match.sheet === sheet().id)
						.map((match) => `${match.row}:${match.column}`),
		);
		const current = matches[matchAt];
		state.findCurrent =
			!findBar.hidden && current && current.sheet === sheet().id
				? `${current.row}:${current.column}`
				: "";
		for (const [row, tr] of rowEls)
			for (const [col, slot] of state.slots) {
				const td = tr.children[slot];
				if (!td) continue;
				const key = `${row}:${col}`;
				td.classList.toggle("find-hit", state.findHits.has(key));
				td.classList.toggle("find-current", state.findCurrent === key);
			}
	}
	function showMatch(by: number, at?: number) {
		if (!matches.length) return countFind();
		matchAt =
			at ??
			(Math.max(matchAt, by < 0 ? 0 : -1) + by + matches.length) %
				matches.length;
		const match = matches[matchAt]!;
		if (match.sheet !== sheet().id) switchTab(match.sheet);
		state.tabBounds = undefined;
		state.selection = {
			anchor: { row: match.row, column: match.column },
			focus: { row: match.row, column: match.column },
		};
		const d = dimensions();
		selectionChanged(match.row >= d.rows || match.column >= d.columns);
		reveal();
		countFind();
		paintFind();
	}
	function openFind() {
		if (findBar.hidden) {
			const label = rangeLabel(state.selection);
			openingRange = label.includes(":")
				? { label, sheetId: sheet().id, outputId: state.loaded?.output.id }
				: null;
		}
		findBar.hidden = false;
		replaceToggle.hidden = !ctx.editable();
		findInput.select();
		findInput.focus();
		search();
	}
	function closeFind() {
		findBar.hidden = true;
		setReplaceMode(false);
		matches = [];
		paintFind();
		table.focus({ preventScroll: true });
	}
	function setReplaceMode(open: boolean) {
		replaceTarget = open
			? { sheetId: sheet().id, outputId: state.loaded?.output.id }
			: null;
		replacePanel.hidden = !open;
		replaceToggle.setAttribute("aria-expanded", String(open));
		syncFindOptions();
	}
	function openReplace() {
		if (!ctx.editable()) return;
		if (!replaceTarget) {
			const label = rangeLabel(state.selection);
			rangeInput.value = label.includes(":")
				? label
				: !findBar.hidden &&
					  openingRange?.sheetId === sheet().id &&
					  openingRange.outputId === state.loaded?.output.id
					? openingRange.label
					: "";
			replaceInput.value = "";
			setReplaceMode(true);
		}
		findBar.hidden = false;
		replaceToggle.hidden = false;
		search(true);
		findInput.focus();
	}
	function canReplace() {
		return (
			replaceTarget &&
			ctx.editable() &&
			replaceTarget.sheetId === sheet().id &&
			replaceTarget.outputId === state.loaded?.output.id
		);
	}
	function refreshReplace() {
		if (findBar.hidden) return;
		replaceToggle.hidden = !ctx.editable();
		if (!replaceTarget) return;
		if (!canReplace()) {
			setReplaceMode(false);
			openingRange = null;
			replaceStatus.textContent = "";
		}
		const current = matches[matchAt];
		collectMatches();
		matchAt = current
			? matches.findIndex(
					(match) =>
						match.sheet === current.sheet &&
						match.row === current.row &&
						match.column === current.column,
				)
			: -1;
		countFind();
		paintFind();
	}
	function replace(all: boolean) {
		if (!canReplace()) return;
		refreshReplace();
		const current = matches[matchAt];
		const targets = all ? matches : current ? [current] : [];
		if (!targets.length) return;
		const pattern = replacementPattern("g");
		const replacement = replaceInput.value;
		const changes: Array<Coordinate & { input: string }> = [];
		for (const { row, column } of targets) {
			const input = sheet().rows[row]![column]!.input;
			// Check the length before allocating the replacement text.
			let length = input.length;
			for (const hit of input.matchAll(pattern))
				length += replacement.length - hit[0].length;
			if (length > OS_SHEET_CELL_MAX_LENGTH) {
				replaceStatus.textContent = `A replacement would exceed ${OS_SHEET_CELL_MAX_LENGTH} characters in a cell. No cells changed.`;
				return;
			}
			const next = input.replace(pattern, () => replacement);
			if (next !== input) changes.push({ row, column, input: next });
		}
		if (changes.length)
			ctx.edit(() => {
				for (const { row, column, input } of changes)
					ctx.put(row, column, input);
			});
		if (!all && current && matches.length) {
			const next = matches.findIndex(
				(match) =>
					match.row > current.row ||
					(match.row === current.row && match.column > current.column),
			);
			showMatch(0, next < 0 ? 0 : next);
		}
		replaceStatus.textContent = changes.length
			? `${changes.length} ${changes.length === 1 ? "cell" : "cells"} replaced`
			: "No cells changed";
		if ((all ? replaceAll : replaceOne).disabled) replaceInput.focus();
	}
	function syncFindOptions() {
		findOptions.toggleAttribute(
			"data-on",
			findState.matchCase ||
				findState.wholeCell ||
				(!replaceTarget && (findState.formulas || findState.allSheets)),
		);
		findInput.placeholder =
			!replaceTarget && findState.allSheets
				? "Find in all sheets"
				: "Find in sheet";
	}
	findOptions.onclick = () =>
		ctx.popover(findOptions, "Search options", "menu", (panel, close) => {
			const option = (label: string, on: boolean, run: () => void) => {
				const button = document.createElement("button");
				button.type = "button";
				button.setAttribute("role", "menuitemcheckbox");
				button.setAttribute("aria-checked", String(on));
				button.textContent = `${on ? "✓ " : ""}${label}`;
				button.onclick = () => {
					close();
					run();
					syncFindOptions();
					search();
					findInput.focus();
				};
				panel.append(button);
			};
			option(
				"Match case",
				findState.matchCase,
				() => (findState.matchCase = !findState.matchCase),
			);
			option(
				"Match entire cell",
				findState.wholeCell,
				() => (findState.wholeCell = !findState.wholeCell),
			);
			if (replaceTarget) return;
			option(
				"Also search formulas",
				findState.formulas,
				() => (findState.formulas = !findState.formulas),
			);
			panel.append(document.createElement("hr"));
			option(
				"This sheet",
				!findState.allSheets,
				() => (findState.allSheets = false),
			);
			option(
				"All sheets",
				findState.allSheets,
				() => (findState.allSheets = true),
			);
		});
	findInput.oninput = () => search();
	findInput.onkeydown = (event) => {
		if (event.isComposing) return;
		const mod = event.ctrlKey || event.metaKey;
		if (event.key === "Enter" || (mod && event.key.toLowerCase() === "g")) {
			event.preventDefault();
			showMatch(event.shiftKey ? -1 : 1);
		}
	};
	findBar.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && !event.isComposing) {
			event.preventDefault();
			event.stopPropagation();
			closeFind();
		}
	});
	replaceToggle.onclick = () => {
		if (replaceTarget) {
			setReplaceMode(false);
			search();
			findInput.focus();
		} else openReplace();
	};
	rangeInput.oninput = () => search(true);
	replaceInput.oninput = () => (replaceStatus.textContent = "");
	replaceOne.onclick = () => replace(false);
	replaceAll.onclick = () => replace(true);
	q("#find-next").onclick = () => showMatch(1);
	q("#find-previous").onclick = () => showMatch(-1);
	q("#find-close").onclick = closeFind;

	return { findBar, showMatch, openFind, openReplace, refreshReplace };
}
