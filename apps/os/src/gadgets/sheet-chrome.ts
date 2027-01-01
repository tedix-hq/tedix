import { workbookCellLink } from "@tedix/api-contract/utils/workbook-links";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import type { AppRuntimeFormatters } from "../lib/app-runtime-formatting";
import { rangeLabel, selectionStats, type Bounds } from "../lib/sheet-grid";
import { germanCopy } from "@/shared/os-copy-de";
import {
	filteredRows,
	filterEnd,
} from "@tedix/api-contract/utils/workbook-filter";
import { errorHelp, hoursFormula } from "../lib/workbook-table";
import type { SheetState } from "./sheet-state";

interface SheetChromeContext {
	state: Pick<
		SheetState,
		| "draft"
		| "numberContext"
		| "tabsShown"
		| "tabBounds"
		| "selection"
		| "formulaDirty"
		| "editing"
		| "destroyed"
		| "hiddenRows"
		| "myQueries"
		| "myRows"
	>;
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	frame: (run: () => void) => unknown;
	tabs: HTMLSelectElement;
	tabButtons: HTMLElement;
	namebox: HTMLInputElement;
	formula: HTMLInputElement;
	statsBox: HTMLElement;
	toolbar: HTMLElement;
	formatToggles: HTMLButtonElement[];
	alignToggles: HTMLButtonElement[];
	format: AppRuntimeFormatters;
	editable: () => boolean;
}

export function createSheetChrome({
	state,
	q,
	sheet,
	bounds,
	frame,
	tabs,
	tabButtons,
	namebox,
	formula,
	statsBox,
	toolbar,
	formatToggles,
	alignToggles,
	format: display,
	editable,
}: SheetChromeContext) {
	let statsQueued = false;
	// Tabs someone else changed while this person was on another one.
	const touched = new Set<string>();

	function markTabs() {
		touched.delete(sheet().id);
		for (const button of tabButtons.querySelectorAll<HTMLElement>(
			"[data-sheet]",
		)) {
			const changed = touched.has(button.dataset.sheet!);
			button.toggleAttribute("data-touched", changed);
		}
	}

	function renderTabs() {
		const list = state.draft!.workbook!.sheets,
			canShow = editable(),
			active = sheet().id,
			shape = JSON.stringify([
				active,
				canShow,
				list.map((item) => [item.id, item.name, item.hidden]),
			]);
		if (shape === state.tabsShown) return;
		state.tabsShown = shape;
		tabs.replaceChildren();
		tabButtons.replaceChildren();
		for (const item of list) {
			if (item.hidden) {
				if (canShow) {
					const marker = document.createElement("button");
					marker.type = "button";
					marker.textContent = "↔";
					marker.title = `Show ${item.name}`;
					marker.setAttribute("aria-label", marker.title);
					marker.dataset.showSheet = item.id;
					tabButtons.append(marker);
				}
				continue;
			}
			const option = document.createElement("option");
			option.value = item.id;
			option.textContent = item.name;
			const open = item.id === active;
			option.selected = open;
			tabs.append(option);
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = item.name;
			button.title = item.name;
			button.dataset.sheet = item.id;
			button.setAttribute("role", "tab");
			// Not option.selected: a list selects its first option by itself.
			button.setAttribute("aria-selected", String(open));
			tabButtons.append(button);
		}
		markTabs();
	}

	// A reference being typed in the cell box outlasts a later repaint, such as
	// a recalculation or a save landing. Leaving the box drops it.
	let typingRange = false;
	namebox.addEventListener("input", () => {
		typingRange = true;
	});
	namebox.addEventListener("blur", () => {
		typingRange = false;
		syncChrome();
	});

	function syncRange() {
		namebox.value = state.tabBounds
			? rangeLabel({
					anchor: {
						row: state.tabBounds.rowStart,
						column: state.tabBounds.columnStart,
					},
					focus: {
						row: state.tabBounds.rowEnd,
						column: state.tabBounds.columnEnd,
					},
				})
			: rangeLabel(state.selection);
	}

	/** Everything outside the grid that follows the selection. */
	function syncChrome() {
		if (!state.draft) return;
		const { locale } = state.numberContext;
		const source = state.draft.workbook?.locale
			? "workbook"
			: locale
				? "personal"
				: "browser";
		const regional = q("#sheet-locale");
		const label = `Formats: ${locale ?? navigator.language} (${source})`;
		if (regional.textContent !== label) regional.textContent = label;
		const s = sheet();
		if (!typingRange) syncRange();
		const cell =
			s.rows[state.selection.focus.row]?.[state.selection.focus.column];
		if (!state.formulaDirty && !state.editing)
			formula.value = cell?.input ?? "";
		const link = workbookCellLink(cell);
		q("#cell-link").hidden = !link;
		q("#cell-link span").textContent = link ?? "";
		q("#cell-link span").title = link ?? "";
		const format = cell?.format ?? {};
		for (const button of formatToggles)
			button.setAttribute(
				"aria-pressed",
				String(!!format[button.dataset.format as "bold"]),
			);
		const numberFormat = q<HTMLSelectElement>("#number-format");
		numberFormat.value = `${format.numberFormat}:${format.currency}`;
		if (!numberFormat.value)
			numberFormat.value = format.numberFormat ?? "automatic";
		const font = q<HTMLSelectElement>("#font-family");
		const family = format.fontFamily ?? "";
		font.querySelector("[data-imported]")?.remove();
		if (![...font.options].some((option) => option.value === family)) {
			const imported = new Option(family, family);
			imported.dataset.imported = "";
			font.add(imported);
		}
		font.value = family;
		q<HTMLInputElement>("#font-size").value = String(format.fontSize ?? 13);
		q<HTMLSelectElement>("#align").value = format.horizontalAlign ?? "left";
		for (const button of alignToggles)
			button.setAttribute(
				"aria-pressed",
				String(button.dataset.align === (format.horizontalAlign ?? "left")),
			);
		q<HTMLInputElement>("#decimals").value = String(format.decimals ?? 2);
		// Each colour button underlines itself with the cell's current colour.
		for (const [id, color] of [
			["#text-color", format.textColor],
			["#fill-color", format.fillColor],
		] as const) {
			// In the formatting panel on a phone the field stands without its button.
			const swatch = q(id).previousElementSibling as HTMLElement | null;
			if (!swatch) continue;
			swatch.style.background = color ?? "";
			swatch.classList.toggle("none", id === "#fill-color" && !color);
		}
		if (statsQueued) return;
		statsQueued = true;
		frame(() => {
			statsQueued = false;
			if (!state.draft || state.destroyed) return;
			const b = bounds();
			const one = b.rowStart === b.rowEnd && b.columnStart === b.columnEnd;
			const cell = one ? sheet().rows[b.rowStart]?.[b.columnStart] : undefined;
			const problem = errorHelp(cell?.value);
			statsBox.classList.toggle("problem", !!problem);
			if (one) {
				const hours = problem ? undefined : hoursFormula(sheet(), cell?.input);
				statsBox.textContent = hours
					? germanCopy(
							`Part of a day. For hours: ${hours}`,
							`Teil eines Tages. Für Stunden: ${hours}`,
						)
					: problem;
				return;
			}
			const stats = selectionStats(sheet(), b, state.hiddenRows),
				show = (value: number | null) =>
					display.number(value, { maximumFractionDigits: 2 });
			statsBox.textContent = stats.numbers
				? `Sum ${show(stats.sum)} · Average ${show(stats.average)} · Count ${display.count(stats.count)}`
				: stats.count
					? `Count ${display.count(stats.count)}`
					: "";
		});
	}

	/**
	 * Say which filters leave rows out. The shared one is saved in the sheet and
	 * everyone has it; the personal one is this person's own and nobody else's.
	 */
	function syncFilterState() {
		const s = sheet(),
			{ filter } = s,
			button = q<HTMLButtonElement>("#filter-state"),
			mine = q<HTMLButtonElement>("#my-filter-state");
		const left = filter ? filteredRows(s).size : 0;
		button.hidden = !left;
		if (filter && left) {
			const all = filterEnd(s.rows.length, filter) - filter.row,
				rows = germanCopy(
					`${display.count(all - left)} of ${display.count(all)} rows`,
					`${display.count(all - left)} von ${display.count(all)} Zeilen`,
				),
				name = germanCopy("Shared filter", "Gemeinsamer Filter");
			button.disabled = !editable();
			button.textContent = button.disabled
				? `${name}: ${rows}`
				: `${name}: ${rows} · ${germanCopy("Show all", "Alle anzeigen")}`;
			button.title = germanCopy(
				"A shared filter hides rows for everyone in this sheet",
				"Ein gemeinsamer Filter blendet für alle Zeilen in dieser Tabelle aus",
			);
		}
		const { hidden, total } = state.myRows;
		mine.hidden = !hidden.size;
		if (!hidden.size) return;
		mine.textContent = `${germanCopy("My filter", "Mein Filter")}: ${germanCopy(
			`${display.count(total - hidden.size)} of ${display.count(total)} rows`,
			`${display.count(total - hidden.size)} von ${display.count(total)} Zeilen`,
		)} · ${germanCopy("Clear", "Zurücksetzen")}`;
		mine.title = germanCopy(
			`Only you see this: rows containing “${state.myQueries.get(s.id)?.trim() ?? ""}”. Others are not affected.`,
			`Nur Sie sehen das: Zeilen mit „${state.myQueries.get(s.id)?.trim() ?? ""}“. Andere sind nicht betroffen.`,
		);
	}

	/** Hide the least needed tool groups until the toolbar fits on one row. */
	function fitToolbar() {
		const groups = [...toolbar.querySelectorAll<HTMLElement>(".group")];
		for (const group of groups) group.hidden = false;
		for (let priority = 6; priority > 1; priority--) {
			if (toolbar.scrollWidth <= toolbar.clientWidth) break;
			for (const group of groups)
				if (Number(group.dataset.priority) === priority) group.hidden = true;
		}
	}

	return {
		touched,
		markTabs,
		renderTabs,
		syncChrome,
		syncFilterState,
		fitToolbar,
	};
}
