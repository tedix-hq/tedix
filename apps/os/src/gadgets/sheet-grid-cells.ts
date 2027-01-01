import { sheetCellAppearance } from "../lib/sheet-cell-appearance";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookCellLink } from "@tedix/api-contract/utils/workbook-links";
import type { cellFormats } from "@tedix/api-contract/utils/workbook-color-rules";
import { checkColumnDate } from "@tedix/api-contract/utils/workbook-dates";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import { choicesAt } from "@tedix/api-contract/utils/sheet-choice-lists";
import {
	filterDateDay,
	isErrorValue,
} from "@tedix/api-contract/utils/workbook-filter";
import { cellLabel, columnLabel, filterColumns } from "../lib/sheet-grid";
import { errorHelp } from "../lib/workbook-table";
import { columnLeft } from "./sheet-grid-metrics";
import type { SheetState } from "./sheet-state";

/** The filter button lives in the column heading or the in-grid header cell. */
export function paintFilterButton(
	cell: HTMLTableCellElement,
	sheet: OsWorkbookSheet,
	row: number,
	column: number,
) {
	const filter = sheet.filter;
	let button = cell.querySelector<HTMLButtonElement>(":scope > .filter-btn");
	if (filter?.row !== row || !filterColumns(sheet, filter).includes(column)) {
		button?.remove();
		return;
	}
	if (!button) {
		button = document.createElement("button");
		button.type = "button";
		button.className = "filter-btn";
		button.textContent = "▾";
		button.dataset.column = String(column);
		button.onmousedown = (event) => event.stopPropagation();
		cell.append(button);
	}
	const active = !!(
		filter.criteria[column]?.length || filter.conditions?.[column]
	);
	button.toggleAttribute("data-active", active);
	button.setAttribute(
		"aria-label",
		`${active ? "Change filter on column" : "Filter column"} ${columnLabel(column)}`,
	);
}

export function createSheetGridCells(
	state: Pick<
		SheetState,
		"numberContext" | "slots" | "lit" | "findHits" | "findCurrent" | "commented"
	>,
) {
	function makeRow(row: number, gaps: readonly number[], rowSlots: number) {
		const tr = document.createElement("tr");
		tr.setAttribute("aria-rowindex", String(row + 1));
		const index = document.createElement("th");
		index.className = "index";
		index.scope = "row";
		index.dataset.head = String(row);
		index.textContent = String(row + 1);
		tr.append(index);
		const cells: HTMLTableCellElement[] = [];
		for (const [col, slot] of state.slots) {
			const td = document.createElement("td");
			cells[slot] = td;
			td.dataset.row = String(row);
			td.dataset.column = String(col);
			td.id = `sheet-cell-${row}-${col}`;
			td.setAttribute("role", "gridcell");
			td.setAttribute("aria-selected", "false");
			td.append(document.createElement("output"));
		}
		for (const slot of gaps) {
			const td = document.createElement("td");
			td.className = "gap";
			td.setAttribute("aria-hidden", "true");
			cells[slot] = td;
		}
		for (let slot = 1; slot <= rowSlots; slot++) tr.append(cells[slot]!);
		return tr;
	}
	/** Bring one row's values, formats and frozen position up to date. */
	function paintRow(
		tr: HTMLTableRowElement,
		s: OsWorkbookSheet,
		row: number,
		height: number,
		top: number,
		formatOf: ReturnType<typeof cellFormats>,
	) {
		const line = s.rows[row];
		const numberContext = state.numberContext;
		tr.hidden = height === 0;
		if (tr.style.height !== height + "px") {
			tr.style.height = height + "px";
			tr.style.setProperty("--h", height - 1 + "px");
		}
		const here = state.lit.get(s.id);
		const comments = state.commented.filter(
			({ rowStart, rowEnd }) => row >= rowStart && row <= rowEnd,
		);
		const index = tr.firstElementChild as HTMLElement;
		index.style.top = top < 0 ? "" : top + "px";
		index.style.zIndex = top < 0 ? "" : "6";
		for (const [col, slot] of state.slots) {
			const td = tr.children[slot] as HTMLTableCellElement,
				output = td.firstElementChild as HTMLElement,
				cell = line?.[col] ?? null,
				f = formatOf(cell, row, col),
				shown = formatWorkbookNumber(cell, numberContext, Boolean(s.pivot)),
				left = col < s.frozenColumns ? columnLeft(s, col) : -1;
			const link = workbookCellLink(cell);
			const date = checkColumnDate(s, row, col, cell);
			const condition = s.filter?.conditions?.[col];
			const reviewDate =
				s.filter &&
				condition &&
				condition.kind !== "openBalance" &&
				row > s.filter.row &&
				row <= s.filter.endRow &&
				filterDateDay(cell, date) === undefined;
			const text = reviewDate
				? `Review date: ${shown || "blank"}`
				: shown || link || "";
			const warning =
				date?.kind === "ambiguous"
					? "Ambiguous date. Choose a date from the cell menu or enter YYYY-MM-DD."
					: date?.kind === "invalid"
						? "Invalid date. Enter a real date in YYYY-MM-DD format."
						: "";
			const display = warning ? `⚠ ${text}` : text;
			if (output.textContent !== display) output.textContent = display;
			const label = `${cellLabel({ row, column: col })}: ${text.trim() ? text : "blank"}${warning ? `. ${warning}` : ""}`;
			if (td.getAttribute("aria-label") !== label)
				td.setAttribute("aria-label", label);
			// Numbers line up on the right unless the cell says otherwise.
			const align =
				f?.horizontalAlign ?? (typeof cell?.value === "number" ? "right" : "");
			const look =
				(f?.bold ? "font-weight:bold;" : "") +
				(f?.italic ? "font-style:italic;" : "") +
				(f?.underline || f?.strike
					? `text-decoration:${f.underline ? "underline " : ""}${f.strike ? "line-through" : ""};`
					: "") +
				(f?.fontSize ? `font-size:${f.fontSize}px;` : "") +
				(align ? `text-align:${align};` : "") +
				(top >= 0 || left >= 0
					? `position:sticky;${top >= 0 ? `top:${top}px;` : ""}${left >= 0 ? `left:${left}px;` : ""}z-index:${top >= 0 && left >= 0 ? 4 : 2};`
					: "");
			const key =
				look +
				JSON.stringify([f?.textColor, f?.fillColor, f?.fontFamily, f?.borders]);
			if (td.dataset.look !== key) {
				td.dataset.look = key;
				td.style.cssText = look;
				const appearance = sheetCellAppearance(f);
				if (appearance.fontFamily) td.style.fontFamily = appearance.fontFamily;
				for (const [side, border] of [
					["left", appearance.borderLeft],
					["right", appearance.borderRight],
					["top", appearance.borderTop],
					["bottom", appearance.borderBottom],
				] as const)
					if (border) td.style.setProperty("--cell-border-" + side, border);
				if (f?.textColor) td.style.color = f.textColor;
				if (f?.fillColor) td.style.backgroundColor = f.fillColor;
			}
			td.classList.toggle("cell-link", !!link);
			td.classList.toggle("cell-sourced", !!cell?.source);
			td.classList.toggle("wrap", !!f?.wrap);
			const failed = isErrorValue(cell?.value);
			td.classList.toggle("error", failed);
			if (warning) td.title = warning;
			else if (failed) td.title = errorHelp(cell?.value);
			else if (td.title) td.removeAttribute("title");
			td.classList.toggle("find-hit", state.findHits.has(row + ":" + col));
			td.classList.toggle(
				"find-current",
				state.findCurrent === row + ":" + col,
			);
			const about = comments.filter(
				({ columnStart, columnEnd }) => col >= columnStart && col <= columnEnd,
			);
			// The corner is on the first row of the cells a comment is about.
			const corner = about.some(
				({ rowStart, columnEnd }) => row === rowStart && col === columnEnd,
			);
			td.classList.toggle("commented", corner);
			td.classList.toggle(
				"comment-on",
				about.some(({ on }) => on),
			);
			if (corner || cell?.source)
				td.setAttribute(
					"aria-description",
					[corner ? "Has a comment" : "", cell?.source ? "Has a source" : ""]
						.filter(Boolean)
						.join(". "),
				);
			else td.removeAttribute("aria-description");
			if (here || td.classList.contains("landed"))
				td.classList.toggle("landed", !!here?.has(row + ":" + col));
			paintFilterButton(td, s, row, col);
			const choices = !s.pivot && choicesAt(s, row, col);
			let arrow = td.querySelector<HTMLButtonElement>(":scope > .choice-btn");
			td.classList.toggle("has-choices", !!choices);
			if (choices && !arrow) {
				arrow = document.createElement("button");
				arrow.type = "button";
				arrow.tabIndex = -1;
				arrow.className = "choice-btn";
				arrow.textContent = "▾";
				arrow.setAttribute(
					"aria-label",
					`Choose a value for ${cellLabel({ row, column: col })}`,
				);
				arrow.setAttribute("aria-haspopup", "menu");
				td.append(arrow);
			} else if (!choices && arrow) arrow.remove();
		}
	}

	return { makeRow, paintRow };
}
