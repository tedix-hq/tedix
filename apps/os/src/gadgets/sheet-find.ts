import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { filteredRows } from "../lib/sheet-grid";
import type { Coordinate } from "../lib/sheet-grid";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import type { SheetState } from "./sheet-client";

interface FindContext {
	state: Pick<
		SheetState,
		| "draft"
		| "selection"
		| "tabBounds"
		| "slots"
		| "hiddenRows"
		| "findHits"
		| "findCurrent"
	>;
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	grid: HTMLElement;
	sheet: () => OsWorkbookSheet;
	dimensions: () => { rows: number; columns: number };
	rowEls: Map<number, HTMLTableRowElement>;
	selectionChanged: (rebuildGrid?: boolean) => void;
	reveal: (point?: Coordinate) => void;
	switchTab: (id: string) => void;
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
		grid,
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
	const findState = {
		matchCase: false,
		wholeCell: false,
		formulas: false,
		allSheets: false,
	};
	let matches: Array<{ sheet: string; row: number; column: number }> = [],
		matchAt = -1,
		filteredMatches = 0;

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
	function search() {
		const query = findInput.value;
		matches = [];
		filteredMatches = 0;
		if (query && state.draft?.workbook) {
			const test = findTest();
			const sheets = findState.allSheets
				? state.draft.workbook.sheets
				: state.draft.workbook.sheets.filter((item) => item.id === sheet().id);
			for (const item of sheets) {
				const hidden =
					item.id === sheet().id ? state.hiddenRows : filteredRows(item);
				item.rows.forEach((line, row) =>
					line?.forEach((cell, column) => {
						if (!cell) return;
						const input = cell.input ?? "";
						const shown = formatWorkbookNumber(cell, state.draft!.workbook);
						const formula = input.startsWith("=");
						const hit =
							test(shown) ||
							(!formula && test(input)) ||
							(formula && findState.formulas && test(input));
						if (!hit) return;
						if (hidden.has(row)) filteredMatches++;
						else matches.push({ sheet: item.id, row, column });
					}),
				);
			}
		}
		// Typing goes to the first match at or after the active cell.
		const here = state.selection.focus;
		const next = matches.findIndex(
			(match) =>
				(match.sheet === sheet().id &&
					(match.row > here.row ||
						(match.row === here.row && match.column >= here.column))) ||
				(findState.allSheets &&
					state.draft!.workbook!.sheets.findIndex(
						(item) => item.id === match.sheet,
					) >
						state.draft!.workbook!.sheets.findIndex(
							(item) => item.id === sheet().id,
						)),
		);
		matchAt = -1;
		if (matches.length) showMatch(0, next < 0 ? 0 : next);
		else countFind();
		paintFind();
	}
	function countFind() {
		const query = findInput.value;
		findCount.removeAttribute("data-bad");
		findCount.title =
			filteredMatches === 0
				? ""
				: matches.length
					? `${filteredMatches} more ${filteredMatches === 1 ? "match is" : "matches are"} in rows hidden by a filter`
					: `${filteredMatches} ${filteredMatches === 1 ? "result is" : "results are"} in rows hidden by a filter`;
		if (!query) findCount.textContent = "";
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
		findBar.hidden = false;
		findInput.select();
		findInput.focus();
		if (findInput.value) search();
	}
	function closeFind() {
		findBar.hidden = true;
		matches = [];
		paintFind();
		grid.focus();
	}
	function syncFindOptions() {
		findOptions.toggleAttribute(
			"data-on",
			findState.matchCase ||
				findState.wholeCell ||
				findState.formulas ||
				findState.allSheets,
		);
		findInput.placeholder = findState.allSheets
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
	findInput.oninput = search;
	findInput.onkeydown = (event) => {
		event.stopPropagation();
		const mod = event.ctrlKey || event.metaKey;
		if (event.key === "Enter" || (mod && event.key.toLowerCase() === "g")) {
			event.preventDefault();
			showMatch(event.shiftKey ? -1 : 1);
		} else if (event.key === "Escape") {
			event.preventDefault();
			closeFind();
		}
	};
	q("#find-next").onclick = () => showMatch(1);
	q("#find-previous").onclick = () => showMatch(-1);
	q("#find-close").onclick = closeFind;

	return { findBar, showMatch, openFind };
}
