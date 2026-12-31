import type {
	OsWorkbook,
	OsWorkbookChart,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookRangeText } from "@tedix/api-contract/utils/os-workbook-pivot";
import { slideSheetValues } from "@tedix/api-contract/utils/slide-sheet-values";
import {
	setSheetClipboard,
	writeSheetClipboard,
} from "./office-sheet-clipboard";
import type { Bounds } from "../lib/sheet-grid";
import {
	chartData,
	chartSvg,
} from "@tedix/api-contract/utils/os-workbook-charts";
import {
	hasHeaderRow,
	tableRange,
	withoutTotalRow,
} from "../lib/workbook-table";
import { columnLeft, HEAD, INDEX, ROW } from "./sheet-grid-metrics";
import type { SheetState } from "./sheet-state";

interface ChartsContext {
	state: Pick<SheetState, "draft" | "loaded">;
	chartLayer: HTMLElement;
	grid: HTMLElement;
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	rowOffsets: () => number[];
	editable: () => boolean;
	note: (value: string, error?: boolean, time?: number) => void;
	ensure: (row: number, column: number) => void;
	workbook: (change: (workbook: OsWorkbook) => OsWorkbook) => void;
}

const GAP = 16;

/** Beside the data where that is free and in view, otherwise under everything. */
function placeChart(
	sheet: OsWorkbookSheet,
	range: Bounds,
	grid: HTMLElement,
	rowOffsets: number[],
) {
	const top = (row: number) => HEAD + (rowOffsets[row] ?? row * ROW);
	const view = grid.clientWidth || Infinity;
	const width = Math.round(
		Math.max(240, Math.min(520, view - INDEX - GAP * 2)),
	);
	const height = 320;
	const x = columnLeft(sheet, range.columnEnd + 1) + GAP;
	const y = top(range.rowStart);
	const covers = sheet.rows.some(
		(row, index) =>
			top(index + 1) > y &&
			top(index) < y + height &&
			row.some(
				(cell, column) => column > range.columnEnd && !!cell?.input.trim(),
			),
	);
	if (!covers && x + width <= grid.scrollLeft + view)
		return { x, y, width, height };
	const last = sheet.rows.findLastIndex((row) =>
		row.some((cell) => cell?.input.trim()),
	);
	const under = (sheet.charts ?? []).reduce(
		(end, chart) => Math.max(end, chart.y + chart.height),
		top(last + 1),
	);
	return {
		x: columnLeft(sheet, range.columnStart) + GAP,
		y: under + GAP,
		width,
		height,
	};
}

export function createSheetCharts(ctx: ChartsContext) {
	const { state, chartLayer, grid, q, sheet, bounds } = ctx;
	// Read sync callbacks when invoked; they are created after this module.
	const workbook: ChartsContext["workbook"] = (change) => ctx.workbook(change);
	function renderCharts() {
		const active = document.activeElement;
		const focusedHeaderChart = active?.matches(
			'.sheet-chart input[type="checkbox"]',
		)
			? active.closest<HTMLElement>(".sheet-chart")?.dataset.chart
			: undefined;
		chartLayer.replaceChildren();
		if (!state.draft) return;
		const current = sheet();
		const editable = ctx.editable();
		for (const chart of current.charts ?? []) {
			const card = document.createElement("section");
			card.className = "sheet-chart";
			card.dataset.chart = chart.id;
			card.style.left = `${chart.x}px`;
			card.style.top = `${chart.y}px`;
			card.style.width = `${chart.width}px`;
			card.style.height = `${chart.height}px`;
			card.setAttribute("aria-label", chart.title || "Spreadsheet chart");
			card.tabIndex = 0;
			for (const event of ["mousedown", "click", "dblclick", "contextmenu"])
				card.addEventListener(event, (e) => e.stopPropagation());

			const header = document.createElement("header");
			const title = document.createElement("strong");
			title.textContent = chart.title || chart.range;
			header.append(title);
			const type = document.createElement("select");
			type.disabled = !editable;
			type.setAttribute("aria-label", "Chart type");
			for (const [value, label] of [
				["line", "Line"],
				["area", "Area"],
				["pie", "Pie"],
				["stackedBar", "Stacked bar"],
				["column", "Column"],
			] as const) {
				const option = document.createElement("option");
				option.value = value;
				option.textContent = label;
				option.selected = value === chart.type;
				type.append(option);
			}
			const updateChart = (
				changes: Partial<Pick<OsWorkbookChart, "type" | "firstRowHeaders">>,
			) =>
				workbook((value) => ({
					...value,
					sheets: value.sheets.map((item) =>
						item.id === current.id
							? {
									...item,
									charts: (item.charts ?? []).map((saved) =>
										saved.id === chart.id ? { ...saved, ...changes } : saved,
									),
								}
							: item,
					),
				}));
			type.onchange = () =>
				updateChart({ type: type.value as OsWorkbookChart["type"] });
			const headerLabel = document.createElement("label");
			const firstRowHeaders = document.createElement("input");
			firstRowHeaders.type = "checkbox";
			firstRowHeaders.checked = chart.firstRowHeaders;
			firstRowHeaders.disabled = !editable;
			firstRowHeaders.onchange = () =>
				updateChart({ firstRowHeaders: firstRowHeaders.checked });
			headerLabel.append(firstRowHeaders, "Use first row as headers");
			const remove = document.createElement("button");
			remove.type = "button";
			remove.disabled = !editable;
			remove.textContent = "Remove";
			remove.setAttribute("aria-label", "Remove chart");
			remove.onclick = () =>
				workbook((value) => ({
					...value,
					sheets: value.sheets.map((item) =>
						item.id === current.id
							? {
									...item,
									charts: (item.charts ?? []).filter(
										(saved) => saved.id !== chart.id,
									),
								}
							: item,
					),
				}));
			const copy = document.createElement("button");
			copy.type = "button";
			copy.textContent = "Copy";
			copy.setAttribute("aria-label", "Copy chart");
			const copyChart = async (event?: ClipboardEvent) => {
				if (!state.loaded || !state.draft) return;
				event?.preventDefault();
				const source = {
					kind: "chart" as const,
					outputId: state.loaded.output.id,
					sheetId: current.id,
					chartId: chart.id,
				};
				const values = slideSheetValues(state.draft.workbook, current, source);
				if (!values) {
					ctx.note(
						"This chart has no values or is too large for Slides.",
						true,
					);
					return;
				}
				const text = chart.title || "Sheet chart";
				try {
					if (event?.clipboardData)
						setSheetClipboard(event.clipboardData, text, { source, values });
					else await writeSheetClipboard(text, { source, values });
					ctx.note("Chart copied. Open Slides and paste.", false, 3500);
				} catch {
					ctx.note("The chart could not be copied.", true);
				}
			};
			copy.onclick = () => void copyChart();
			card.addEventListener("copy", (event) => {
				if (event.target === card) void copyChart(event);
			});
			header.append(type, headerLabel, copy, remove);
			const graphic = document.createElement("div");
			graphic.innerHTML = chartSvg(chart, chartData(current, chart));
			card.append(header, graphic);
			chartLayer.append(card);
			if (chart.id === focusedHeaderChart)
				firstRowHeaders.focus({ preventScroll: true });
		}
	}
	q("#add-chart").onclick = () => {
		if (!ctx.editable()) return;
		const current = sheet();
		if ((current.charts?.length ?? 0) >= 100) {
			ctx.note("A sheet can hold up to 100 charts.", true);
			return;
		}
		let selected = bounds();
		// From one cell, chart the table around it without its total.
		if (
			selected.rowStart === selected.rowEnd &&
			selected.columnStart === selected.columnEnd
		)
			selected = withoutTotalRow(current, tableRange(current, selected));
		const cells = current.rows
			.slice(selected.rowStart, selected.rowEnd + 1)
			.map((row) => row.slice(selected.columnStart, selected.columnEnd + 1));
		if (!cells.some((row) => row.some((c) => typeof c?.value === "number"))) {
			ctx.note("Select the cells with the numbers to chart first.", true);
			return;
		}
		ctx.ensure(selected.rowEnd, selected.columnEnd);
		const firstRowHeaders = hasHeaderRow(sheet(), selected);
		const firstColLabels = selected.columnStart < selected.columnEnd;
		const names = cells.slice(firstRowHeaders ? 1 : 0).map((row) => row[0]);
		const heading = (column: number) =>
			firstRowHeaders ? String(cells[0]?.[column]?.value ?? "").trim() : "";
		const series = heading(firstColLabels ? 1 : 0);
		const labels = firstColLabels ? heading(0) : "";
		const title =
			series && selected.columnEnd - selected.columnStart <= 1
				? labels
					? `${series} by ${labels}`
					: series
				: `Chart ${(current.charts?.length ?? 0) + 1}`;
		const place = placeChart(current, selected, grid, ctx.rowOffsets());
		const id = `chart-${crypto.randomUUID()}`;
		const chart: OsWorkbookChart = {
			id,
			// Named items compare best as columns; a line suggests a course.
			type:
				firstColLabels && names.some((cell) => typeof cell?.value === "string")
					? "column"
					: "line",
			range: workbookRangeText(selected),
			title: title.slice(0, 200),
			xAxisTitle: "",
			yAxisTitle: "",
			legend: true,
			firstRowHeaders,
			firstColLabels,
			smooth: false,
			...place,
		};
		workbook((value) => ({
			...value,
			sheets: value.sheets.map((item) =>
				item.id === current.id
					? { ...item, charts: [...(item.charts ?? []), chart] }
					: item,
			),
		}));
		// A chart that opens out of view looks like nothing happened.
		if (place.y + place.height > grid.scrollTop + grid.clientHeight)
			grid.scrollTop = place.y - HEAD - GAP;
		if (place.x < grid.scrollLeft + INDEX) grid.scrollLeft = 0;
	};
	return { renderCharts };
}
