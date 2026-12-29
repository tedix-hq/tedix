import type {
	OsWorkbook,
	OsWorkbookChart,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookRangeText } from "@tedix/api-contract/utils/os-workbook-pivot";
import type { Bounds } from "../lib/sheet-grid";
import {
	chartData,
	chartSvg,
} from "@tedix/api-contract/utils/os-workbook-charts";
import { HEAD, INDEX, ROW } from "./sheet-grid-metrics";
import type { SheetState } from "./sheet-state";

interface ChartsContext {
	state: Pick<SheetState, "draft">;
	chartLayer: HTMLElement;
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	rowOffsets: () => number[];
	editable: () => boolean;
	note: (value: string, error?: boolean, time?: number) => void;
	ensure: (row: number, column: number) => void;
	workbook: (change: (workbook: OsWorkbook) => OsWorkbook) => void;
}

export function createSheetCharts(ctx: ChartsContext) {
	const { state, chartLayer, q, sheet, bounds } = ctx;
	// Read sync callbacks when invoked; they are created after this module.
	const workbook: ChartsContext["workbook"] = (change) => ctx.workbook(change);
	function renderCharts() {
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
			] as const) {
				const option = document.createElement("option");
				option.value = value;
				option.textContent = label;
				option.selected = value === chart.type;
				type.append(option);
			}
			type.onchange = () =>
				workbook((value) => ({
					...value,
					sheets: value.sheets.map((item) =>
						item.id === current.id
							? {
									...item,
									charts: (item.charts ?? []).map((saved) =>
										saved.id === chart.id
											? {
													...saved,
													type: type.value as OsWorkbookChart["type"],
												}
											: saved,
									),
								}
							: item,
					),
				}));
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
			header.append(type, remove);
			const graphic = document.createElement("div");
			graphic.innerHTML = chartSvg(chart, chartData(current, chart));
			card.append(header, graphic);
			chartLayer.append(card);
		}
	}
	q("#add-chart").onclick = () => {
		if (!ctx.editable()) return;
		const current = sheet();
		if ((current.charts?.length ?? 0) >= 100) {
			ctx.note("A sheet can hold up to 100 charts.", true);
			return;
		}
		const selected = bounds();
		ctx.ensure(selected.rowEnd, selected.columnEnd);
		const id = `chart-${crypto.randomUUID()}`;
		const chart: OsWorkbookChart = {
			id,
			type: "line",
			range: workbookRangeText(selected),
			title: `Chart ${current.charts?.length ? current.charts.length + 1 : 1}`,
			xAxisTitle: "",
			yAxisTitle: "",
			legend: true,
			firstRowHeaders: false,
			firstColLabels: selected.columnStart < selected.columnEnd,
			smooth: false,
			x:
				INDEX +
				current.columns
					.slice(0, selected.columnEnd + 1)
					.reduce((sum, column) => sum + column.width, 0) +
				16,
			y:
				HEAD + (ctx.rowOffsets()[selected.rowStart] ?? selected.rowStart * ROW),
			width: 520,
			height: 320,
		};
		workbook((value) => ({
			...value,
			sheets: value.sheets.map((item) =>
				item.id === current.id
					? { ...item, charts: [...(item.charts ?? []), chart] }
					: item,
			),
		}));
	};
	return { renderCharts };
}
