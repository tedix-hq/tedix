import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import {
	columnLabel,
	detectFilterRange,
	filterChoices,
	filterColumns,
} from "../lib/sheet-grid";
import { sortFilter } from "../lib/workbook-sort-fill";
import { germanCopy } from "@/shared/os-copy-de";
import type { Bounds } from "../lib/sheet-grid";
import type { OsWorkbook } from "@tedix/api-contract/schemas/os-output-workbook";
import type { SheetState } from "./sheet-state";

/** Most values one column's filter can choose. */
const MAX_FILTER_CHOICES = 500;

function dateInput(value = "") {
	const input = document.createElement("input");
	input.type = "date";
	input.min = "1900-01-01";
	input.max = "9999-12-31";
	input.required = true;
	input.value = value;
	return input;
}

function labelledField(
	name: string,
	text: string,
	control: HTMLInputElement | HTMLSelectElement,
) {
	const label = document.createElement("label");
	const caption = document.createElement("span");
	caption.id = `filter-${name}-label`;
	caption.textContent = text;
	control.setAttribute("aria-labelledby", caption.id);
	label.append(caption, control);
	return label;
}

interface FiltersContext {
	state: Pick<
		SheetState,
		"draft" | "numberContext" | "selection" | "myQueries"
	>;
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	syncGrid: () => void;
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
		options?: { form: boolean },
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
	/** Show every row again, for everyone; the filter's headings stay. */
	function showAllRows() {
		const { filter } = sheet();
		if (!filter || !ctx.editable()) return;
		const { conditions: _rules, ...rest } = filter;
		setFilter({ ...rest, criteria: {} });
	}
	/** Narrow the open sheet to rows with this text, for this person only. */
	function setMine(query: string) {
		const id = sheet().id;
		if (query.trim()) state.myQueries.set(id, query);
		else state.myQueries.delete(id);
		ctx.syncGrid();
	}
	/** The person's own filter: typed here, seen here, never saved. */
	function openMyFilter(anchor: HTMLElement = ctx.q("#more")) {
		const id = sheet().id;
		ctx.popover(
			anchor,
			germanCopy("Filter rows just for me", "Zeilen nur für mich filtern"),
			"dialog",
			(panel, close) => {
				panel.classList.add("my-filter");
				const label = document.createElement("label");
				const input = document.createElement("input");
				input.type = "search";
				input.value = state.myQueries.get(id) ?? "";
				input.placeholder = germanCopy("Filter rows…", "Zeilen filtern …");
				input.setAttribute(
					"aria-label",
					germanCopy("Filter rows just for me", "Zeilen nur für mich filtern"),
				);
				input.autocomplete = "off";
				label.append(
					germanCopy("Show only rows containing", "Nur Zeilen anzeigen mit"),
					input,
				);
				const hint = document.createElement("small");
				hint.textContent = germanCopy(
					"Only you see this, and only in this window. Everyone else keeps their own view of the sheet.",
					"Nur Sie sehen das, und nur in diesem Fenster. Alle anderen behalten ihre eigene Ansicht.",
				);
				const actions = document.createElement("div");
				actions.className = "filter-actions";
				const clear = document.createElement("button");
				clear.type = "button";
				clear.textContent = germanCopy("Clear", "Zurücksetzen");
				clear.disabled = !input.value;
				const done = document.createElement("button");
				done.type = "button";
				done.className = "primary";
				done.textContent = germanCopy("Done", "Fertig");
				input.oninput = () => {
					clear.disabled = !input.value;
					setMine(input.value);
				};
				input.onkeydown = (event) => {
					event.stopPropagation();
					if (event.key === "Enter") {
						event.preventDefault();
						done.click();
					}
				};
				clear.onclick = () => {
					input.value = "";
					clear.disabled = true;
					setMine("");
					input.focus();
				};
				done.onclick = () => close();
				actions.append(clear, done);
				panel.append(label, hint, actions);
				requestAnimationFrame(() => input.focus());
			},
			{ form: true },
		);
	}
	/** One column's filter: sort, and choose which values show. */
	function openFilter(anchor: HTMLElement, column: number) {
		const s = sheet(),
			filter = s.filter;
		if (!filter) return;
		const headingFor = (index: number) =>
			(filter.row >= 0 &&
				formatWorkbookNumber(
					s.rows[filter.row]?.[index] ?? null,
					state.numberContext,
				).trim()) ||
			s.columns[index]?.label ||
			columnLabel(index);
		const headingText = `Column ${columnLabel(column)}: ${headingFor(column)}`;
		const choices = filterChoices(s, column, (cell) =>
			formatWorkbookNumber(cell, state.numberContext),
		);
		const current = filter.criteria[String(column)] ?? [];
		const everything = !current.length;
		ctx.popover(
			anchor,
			headingText,
			"dialog",
			(panel, close) => {
				panel.classList.add("filter-menu");
				const heading = document.createElement("div");
				heading.className = "filter-head";
				heading.textContent = headingText;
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
				const condition = filter.conditions?.[column];
				const mode = document.createElement("select");
				mode.setAttribute("aria-label", "Filter by");
				mode.add(new Option("Choose values", "values"));
				mode.add(new Option("Date before", "dateBefore"));
				mode.add(
					new Option(
						germanCopy("Calendar month", "Kalendermonat"),
						"dateMonth",
					),
				);
				mode.add(
					new Option(germanCopy("Date range", "Datumsbereich"), "dateRange"),
				);
				mode.add(new Option("More than…", "openBalance"));
				mode.value = condition?.kind ?? "values";
				const day = dateInput(
					condition?.kind === "dateBefore" ? condition.day : "",
				);
				const dateField = document.createElement("label");
				const dateLabel = document.createElement("span");
				dateLabel.id = "filter-date-before-label";
				dateLabel.textContent = germanCopy("Cutoff date", "Stichtag");
				const hint = document.createElement("small");
				hint.id = "filter-date-before-hint";
				hint.textContent = germanCopy(
					"Only earlier dates match. Missing or unrecognized dates stay visible for review.",
					"Nur frühere Daten werden angezeigt. Fehlende oder unbekannte Daten bleiben zur Prüfung sichtbar.",
				);
				day.setAttribute("aria-labelledby", dateLabel.id);
				day.setAttribute("aria-describedby", hint.id);
				dateField.append(
					dateLabel,
					" ",
					day,
					document.createElement("br"),
					hint,
				);
				const month = document.createElement("select");
				const months = germanCopy(
					"January February March April May June July August September October November December",
					"Januar Februar März April Mai Juni Juli August September Oktober November Dezember",
				).split(" ");
				for (const [index, name] of months.entries())
					month.add(new Option(name, String(index + 1).padStart(2, "0")));
				const year = document.createElement("input");
				year.type = "number";
				year.min = "1900";
				year.max = "9999";
				year.required = true;
				const today = new Date();
				month.value =
					condition?.kind === "dateMonth"
						? condition.month.slice(5)
						: String(today.getMonth() + 1).padStart(2, "0");
				year.value =
					condition?.kind === "dateMonth"
						? condition.month.slice(0, 4)
						: String(today.getFullYear());
				const monthFields = document.createElement("div");
				monthFields.className = "filter-date-fields";
				monthFields.append(
					labelledField("month", germanCopy("Month", "Monat"), month),
					labelledField("year", germanCopy("Year", "Jahr"), year),
				);
				const start = dateInput(
					condition?.kind === "dateRange" ? condition.start : "",
				);
				const end = dateInput(
					condition?.kind === "dateRange" ? condition.end : "",
				);
				const rangeFields = document.createElement("div");
				rangeFields.className = "filter-date-fields";
				rangeFields.append(
					labelledField(
						"range-start",
						germanCopy("Start date", "Startdatum"),
						start,
					),
					labelledField("range-end", germanCopy("End date", "Enddatum"), end),
				);
				const rangeHint = document.createElement("small");
				rangeHint.id = "filter-date-range-hint";
				rangeHint.textContent = germanCopy(
					"Both ends are included. Blank or unrecognized dates stay visible for review.",
					"Erstes und letztes Datum zählen mit. Fehlende oder unbekannte Daten bleiben zur Prüfung sichtbar.",
				);
				for (const input of [month, year, start, end])
					input.setAttribute("aria-describedby", rangeHint.id);
				const updateEndValidity = () =>
					end.setCustomValidity(
						end.value && start.value && end.value < start.value
							? germanCopy(
									"End date must be on or after the start date.",
									"Das Enddatum darf nicht vor dem Startdatum liegen.",
								)
							: "",
					);
				start.oninput = end.oninput = updateEndValidity;
				const paid = document.createElement("select");
				paid.add(new Option("0", ""));
				for (const index of filterColumns(s, filter)) {
					if (index === column) continue;
					paid.add(
						new Option(
							`${columnLabel(index)}: ${headingFor(index)}`,
							String(index),
						),
					);
				}
				if (
					condition?.kind === "openBalance" &&
					condition.paidColumn !== undefined
				)
					paid.value = String(condition.paidColumn);
				const balanceField = document.createElement("label");
				balanceField.append("More than ", paid);
				const values = document.createElement("div");
				panel.append(
					mode,
					dateField,
					monthFields,
					rangeFields,
					rangeHint,
					balanceField,
					values,
				);
				const showFields = () => {
					values.hidden = mode.value !== "values";
					dateField.hidden = mode.value !== "dateBefore";
					monthFields.hidden = mode.value !== "dateMonth";
					rangeFields.hidden = mode.value !== "dateRange";
					rangeHint.hidden = monthFields.hidden && rangeFields.hidden;
					balanceField.hidden = mode.value !== "openBalance";
				};
				mode.onchange = showFields;
				showFields();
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
					values.append(search);
					if (!condition) requestAnimationFrame(() => search.focus());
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
					values.append(links);
				}
				values.append(list);
				type Condition = NonNullable<typeof filter.conditions>[string];
				function saveColumn(tokens: string[], rule?: Condition) {
					close();
					const now = sheet().filter;
					if (!now || !ctx.editable()) return;
					const criteria = { ...now.criteria };
					const conditions = { ...now.conditions };
					if (tokens.length) criteria[column] = tokens;
					else delete criteria[column];
					if (rule) conditions[column] = rule;
					else delete conditions[column];
					setFilter({
						...now,
						criteria,
						conditions: Object.keys(conditions).length ? conditions : undefined,
					});
				}
				const actions = document.createElement("div");
				actions.className = "filter-actions";
				if (current.length || condition) {
					const reset = document.createElement("button");
					reset.type = "button";
					reset.textContent = "Reset";
					reset.disabled = !ctx.editable();
					reset.onclick = () => saveColumn([]);
					actions.append(reset);
				}
				apply.onclick = () => {
					if (mode.value === "dateBefore") {
						if (day.reportValidity())
							saveColumn([], { kind: "dateBefore", day: day.value });
						return;
					}
					if (mode.value === "dateMonth") {
						if (year.reportValidity())
							saveColumn([], {
								kind: "dateMonth",
								month: `${year.valueAsNumber}-${month.value}`,
							});
						return;
					}
					if (mode.value === "dateRange") {
						updateEndValidity();
						if (start.reportValidity() && end.reportValidity())
							saveColumn([], {
								kind: "dateRange",
								start: start.value,
								end: end.value,
							});
						return;
					}
					if (mode.value === "openBalance") {
						saveColumn([], {
							kind: "openBalance",
							...(paid.value && { paidColumn: Number(paid.value) }),
						});
						return;
					}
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
					saveColumn(
						chosen.length === boxes.length
							? []
							: chosen.length
								? chosen
								: ["x:__none__"],
					);
				};
				actions.append(apply);
				panel.append(actions);
			},
			{ form: true },
		);
	}

	return { toggleFilter, openFilter, showAllRows, openMyFilter, setMine };
}
