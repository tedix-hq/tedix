import {
	columnName,
	readOsWorkbookPivotCount,
} from "@tedix/api-contract/utils/os-workbook-pivot";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { isGermanOsLocale } from "@/shared/os-copy-de";
import type { SheetState } from "./sheet-state";

export const pivotRowsButton = `<button type="button" id="view-pivot-rows" aria-haspopup="dialog" hidden>View source rows</button>`;

export const pivotRowsMarkup = `
<dialog id="pivot-rows" aria-labelledby="pivot-rows-title" aria-describedby="pivot-rows-source">
	<div class="sheet-options">
		<h2 id="pivot-rows-title">Rows behind the count</h2>
		<p id="pivot-rows-source"></p>
		<p id="pivot-rows-status" role="status"></p>
		<div class="pivot-rows-scroll" tabindex="0" role="region" aria-label="Contributing rows">
			<table aria-label="Contributing rows"><thead></thead><tbody></tbody></table>
		</div>
		<footer>
			<button type="button" id="pivot-rows-previous">Previous rows</button>
			<button type="button" id="pivot-rows-next">Next rows</button>
			<form method="dialog"><button autofocus>Close</button></form>
		</footer>
	</div>
</dialog>`;

export const PIVOT_ROWS_CSS = `
	.formula:has(#view-pivot-rows:not([hidden])){height:auto;min-height:36px}
	#view-pivot-rows{flex:none;min-height:32px;margin-inline:4px;padding:0 8px;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--primary);cursor:pointer}
	#view-pivot-rows:hover,#pivot-rows button:hover:not(:disabled){background:var(--hover)}
	#pivot-rows{width:min(760px,calc(100% - 24px));max-height:calc(100% - 24px);padding:16px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--fg);overflow-wrap:anywhere}
	#pivot-rows::backdrop{background:rgb(0 0 0 / .3)}
	#pivot-rows>.sheet-options{grid-template-rows:auto auto auto minmax(0,1fr) auto}
	#pivot-rows footer{flex-wrap:wrap}
	#pivot-rows button:disabled{opacity:.55;cursor:default}
	.pivot-rows-scroll{max-height:45vh;overflow:auto;overscroll-behavior:contain;border:1px solid var(--line);border-radius:6px}
	#pivot-rows table{min-width:100%;table-layout:auto;text-align:start}
	#pivot-rows :is(th,td){padding:6px 8px;text-align:start;max-width:240px;white-space:pre-wrap;user-select:text;cursor:text}
	#pivot-rows th{background:var(--surface)}
	#pivot-rows td{min-width:64px}
	@media(pointer:coarse){#view-pivot-rows,#pivot-rows button{min-height:44px}}
`;

export function bindPivotRows(
	root: HTMLElement,
	state: SheetState,
	sheet: () => OsWorkbookSheet,
) {
	const button = root.querySelector<HTMLButtonElement>("#view-pivot-rows")!;
	const dialog = root.querySelector<HTMLDialogElement>("#pivot-rows")!;
	const source = dialog.querySelector("#pivot-rows-source")!;
	const status = dialog.querySelector("#pivot-rows-status")!;
	const scroll = dialog.querySelector<HTMLElement>(".pivot-rows-scroll")!;
	const table = dialog.querySelector<HTMLTableElement>("table")!;
	const next = dialog.querySelector<HTMLButtonElement>("#pivot-rows-next")!;
	const previous = dialog.querySelector<HTMLButtonElement>(
		"#pivot-rows-previous",
	)!;
	let showPage: ((offset: number) => void) | undefined;
	let nextOffset: number | null = null;
	const back: number[] = [];
	let shownOffset = 0;

	function refreshSelection() {
		const { anchor, focus } = state.selection;
		button.hidden =
			!state.available ||
			!state.draft ||
			anchor.row !== focus.row ||
			anchor.column !== focus.column ||
			focus.column === 0 ||
			sheet().pivot?.aggregate !== "count" ||
			typeof sheet().rows[focus.row]?.[focus.column]?.value !== "number";
	}

	button.addEventListener("click", () => {
		const saved = state.loaded?.revision;
		const { row, column } = state.selection.focus;
		const active = sheet();
		const sheetId = active.id;
		const count = active.rows[row]?.[column]?.value;
		const rowLabel = active.rows[row]?.[0]?.value;
		const columnLabel = active.columns[column]?.label;
		const address = `${columnName(column)}${row + 1}`;
		const german = isGermanOsLocale();
		shownOffset = 0;
		back.length = 0;
		showPage = (offset) => {
			const result =
				saved && !state.dirty
					? readOsWorkbookPivotCount(saved.content.workbook, {
							sheetId,
							row,
							column,
							offset,
						})
					: null;
			const matchesDisplay =
				result?.count === count &&
				result?.rowLabel === rowLabel &&
				result?.columnLabel === columnLabel;
			table.tHead!.replaceChildren();
			table.tBodies[0]!.replaceChildren();
			scroll.hidden = !result?.rows.length || !matchesDisplay;
			nextOffset = matchesDisplay ? (result?.nextOffset ?? null) : null;
			next.disabled = nextOffset === null;
			previous.disabled = back.length === 0;
			shownOffset = offset;
			source.textContent = "";
			if (!result || !saved || !matchesDisplay) {
				status.textContent = german
					? "Die Quellzeilen für diese gespeicherte Anzahl sind nicht verfügbar."
					: "Source rows are unavailable for this saved count.";
				return;
			}
			source.textContent = `${address} · ${result.sourceSheetName} · ${result.sourceRange} · ${german ? "Version" : "Revision"} ${saved.revision}`;
			status.textContent = result.count
				? german
					? `Zeilen ${offset + 1}–${offset + result.rows.length} von ${result.count}`
					: `Showing ${offset + 1}–${offset + result.rows.length} of ${result.count} rows`
				: german
					? "Keine beitragenden Zeilen"
					: "No contributing rows";

			const header = table.tHead!.insertRow();
			for (const label of [
				german ? "Quellzeile" : "Source row",
				...result.columns.map(({ label, address }) => `${label} · ${address}`),
			]) {
				const cell = document.createElement("th");
				cell.scope = "col";
				cell.textContent = label;
				header.append(cell);
			}
			for (const { rowNumber, values } of result.rows) {
				const tr = table.tBodies[0]!.insertRow();
				const number = document.createElement("th");
				number.scope = "row";
				number.textContent = String(rowNumber);
				tr.append(number);
				for (const value of values)
					tr.insertCell().textContent = value === null ? "" : String(value);
			}
			scroll.scrollTop = 0;
		};
		showPage(0);
		dialog.showModal();
	});
	next.addEventListener("click", () => {
		if (nextOffset === null) return;
		back.push(shownOffset);
		showPage?.(nextOffset);
		if (next.disabled) previous.focus();
	});
	previous.addEventListener("click", () => {
		const offset = back.pop();
		if (offset === undefined) return;
		showPage?.(offset);
		if (previous.disabled) next.focus();
	});

	function clear() {
		showPage = undefined;
		source.textContent = "";
		status.textContent = "";
		table.tHead!.replaceChildren();
		table.tBodies[0]!.replaceChildren();
	}
	dialog.addEventListener("close", () => {
		if (!dialog.open) clear();
	});
	return {
		refreshSelection,
		close() {
			if (dialog.open) dialog.close();
			clear();
			refreshSelection();
		},
	};
}
