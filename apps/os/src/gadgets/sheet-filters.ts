import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import {
	columnLabel,
	detectFilterRange,
	filterChoices,
} from "../lib/sheet-grid";
import { sortFilter } from "../lib/workbook-sort-fill";
import type { Bounds } from "../lib/sheet-grid";
import type { OsWorkbook } from "@tedix/api-contract/schemas/os-output-workbook";
import type { SheetState } from "./sheet-state";

/** Most values one column's filter can choose. */
const MAX_FILTER_CHOICES = 500;

interface FiltersContext {
	state: Pick<SheetState, "draft" | "numberContext" | "selection">;
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	editable: () => boolean;
	note: (value: string, error?: boolean, time?: number) => void;
	workbook: (change: (workbook: OsWorkbook) => OsWorkbook) => void;
	popover: (
		at: HTMLElement | { x: number; y: number },
		label: string,
		role: string,
		fill: (panel: HTMLElement, close: () => void) => void,
	) => void;
}

export function createSheetFilters(ctx: FiltersContext) {
	const { state, sheet, bounds } = ctx;
	/** Set or remove the active sheet's filter, as one undo step that saves. */
	function setFilter(filter: OsWorkbookSheet["filter"]) {
		const id = sheet().id;
		ctx.workbook((w) => ({
			...w,
			sheets: w.sheets.map((item) => {
				if (item.id !== id) return item;
				const next = { ...item, filter };
				if (!filter) delete next.filter;
				return next;
			}),
		}));
	}
	/** Turn the filter on (finding the table and its header) or off. */
	function toggleFilter() {
		if (!ctx.editable() || !state.draft) return;
		if (sheet().filter) return setFilter(undefined);
		const found = detectFilterRange(sheet(), bounds(), state.selection.focus);
		if (!found)
			return ctx.note("Choose a range that includes column headings", true);
		setFilter(found);
	}
	/** One column's filter: sort, and choose which values show. */
	function openFilter(anchor: HTMLElement, column: number) {
		const s = sheet(),
			filter = s.filter;
		if (!filter) return;
		const choices = filterChoices(s, column, (cell) =>
			formatWorkbookNumber(cell, state.numberContext),
		);
		const current = filter.criteria[String(column)] ?? [];
		const everything = !current.length;
		ctx.popover(
			anchor,
			`Column ${columnLabel(column)}`,
			"dialog",
			(panel, close) => {
				panel.classList.add("filter-menu");
				const heading = document.createElement("div");
				heading.className = "filter-head";
				heading.textContent = `Column ${columnLabel(column)}`;
				const sorts = document.createElement("div");
				sorts.className = "filter-sorts";
				const sortedBy =
					filter.sort?.column === column ? filter.sort.direction : null;
				for (const [label, direction, disabled] of [
					["Sort A → Z", "asc", false],
					["Sort Z → A", "desc", false],
					["Original order", null, !filter.sort],
				] as const) {
					const sort = document.createElement("button");
					sort.type = "button";
					sort.setAttribute("role", "menuitemcheckbox");
					sort.setAttribute(
						"aria-checked",
						String(direction !== null && sortedBy === direction),
					);
					sort.textContent = `${direction !== null && sortedBy === direction ? "✓ " : ""}${label}`;
					sort.disabled = disabled || !ctx.editable();
					sort.onclick = () => {
						close();
						ctx.workbook((w) => sortFilter(w, sheet().id, column, direction));
					};
					sorts.append(sort);
				}
				const list = document.createElement("div");
				list.className = "filter-values";
				const boxes: Array<{
					token: string;
					label: string;
					box: HTMLInputElement;
					row: HTMLElement;
				}> = [];
				if (!choices.length) {
					const empty = document.createElement("div");
					empty.className = "filter-empty";
					empty.textContent = "There are no values under this heading";
					list.append(empty);
				}
				for (const { token, label } of choices) {
					const row = document.createElement("label");
					row.title = label;
					const box = document.createElement("input");
					box.type = "checkbox";
					box.checked = everything || current.includes(token);
					const text = document.createElement("span");
					text.textContent = label;
					row.append(box, text);
					list.append(row);
					boxes.push({ token, label, box, row });
				}
				const apply = document.createElement("button");
				apply.type = "button";
				apply.className = "primary";
				apply.textContent = "Apply";
				apply.disabled = !ctx.editable();
				panel.append(heading, sorts, document.createElement("hr"));
				if (boxes.length > 6) {
					const search = document.createElement("input");
					search.type = "search";
					search.placeholder = "Search values";
					search.setAttribute("aria-label", "Search filter values");
					search.oninput = () => {
						const query = search.value.trim().toLowerCase();
						for (const entry of boxes)
							entry.row.hidden =
								!!query && !entry.label.toLowerCase().includes(query);
					};
					search.onkeydown = (event) => {
						event.stopPropagation();
						if (event.key === "Enter") {
							event.preventDefault();
							apply.click();
						}
					};
					panel.append(search);
					requestAnimationFrame(() => search.focus());
				}
				if (boxes.length > 1) {
					const links = document.createElement("div");
					links.className = "filter-links";
					const all = document.createElement("button");
					all.type = "button";
					all.textContent = `Select all ${boxes.length}`;
					all.onclick = () =>
						boxes.forEach((entry) => (entry.box.checked = true));
					const none = document.createElement("button");
					none.type = "button";
					none.textContent = "Clear";
					none.onclick = () =>
						boxes.forEach((entry) => (entry.box.checked = false));
					links.append(all, none);
					panel.append(links);
				}
				panel.append(list);
				const actions = document.createElement("div");
				actions.className = "filter-actions";
				if (current.length) {
					const reset = document.createElement("button");
					reset.type = "button";
					reset.textContent = "Reset";
					reset.onclick = () => {
						close();
						const now = sheet().filter;
						if (!now) return;
						const criteria = { ...now.criteria };
						delete criteria[String(column)];
						setFilter({ ...now, criteria });
					};
					actions.append(reset);
				}
				apply.onclick = () => {
					const now = sheet().filter;
					if (!now) return close();
					const chosen = boxes
						.filter((entry) => entry.box.checked)
						.map((entry) => entry.token);
					if (
						chosen.length !== boxes.length &&
						chosen.length > MAX_FILTER_CHOICES
					) {
						ctx.note(
							`Choose no more than ${MAX_FILTER_CHOICES} values, or clear enough choices to stay under the limit`,
							true,
						);
						return;
					}
					close();
					const criteria = { ...now.criteria };
					if (chosen.length === boxes.length) delete criteria[String(column)];
					else
						criteria[String(column)] = chosen.length ? chosen : ["x:__none__"];
					setFilter({ ...now, criteria });
				};
				actions.append(apply);
				panel.append(actions);
			},
		);
	}

	return { toggleFilter, openFilter };
}
