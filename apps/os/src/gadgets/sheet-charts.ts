import type {
	OsWorkbook,
	OsWorkbookChart,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import {
	parseWorkbookRange,
	workbookRangeText,
} from "@tedix/api-contract/utils/os-workbook-pivot";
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
	table: HTMLTableElement;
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

const geometry = {
	x: { label: "Left", min: INDEX, max: 2_000_000 },
	y: { label: "Top", min: HEAD, max: 2_000_000 },
	width: { label: "Width", min: 240, max: 1_600 },
	height: { label: "Height", min: 160, max: 1_200 },
} as const;
type GeometryKey = keyof typeof geometry;
const geometryKeys = Object.keys(geometry) as GeometryKey[];
const minGeometry = (key: GeometryKey, chart: OsWorkbookChart) =>
	Math.min(geometry[key].min, chart[key]);

export const chartSettingsMarkup = `
<dialog id="chart-settings" aria-labelledby="chart-settings-title">
	<form>
		<h2 id="chart-settings-title">Chart settings</h2>
		<label>Title <input name="title" maxlength="200" autofocus></label>
		<div class="chart-fields">
			<label>Data range <input name="range" placeholder="A1:C10" aria-describedby="chart-range-error" spellcheck="false"></label>
			<label>Chart type <select name="type">
				<option value="line">Line</option><option value="area">Area</option>
				<option value="pie">Pie</option><option value="stackedBar">Stacked bar</option>
				<option value="column">Column</option>
			</select></label>
		</div>
		<p id="chart-range-error" role="alert" hidden></p>
		<div class="chart-checks">
			<label><input name="firstRowHeaders" type="checkbox"> Use first row as headers</label>
			<label><input name="firstColLabels" type="checkbox"> Use first column as labels</label>
			<label><input name="legend" type="checkbox"> Show legend</label>
		</div>
		<fieldset><legend>Position (px)</legend><div class="chart-fields">
			${geometryField("x")}${geometryField("y")}
		</div></fieldset>
		<fieldset><legend>Size (px)</legend><div class="chart-fields">
			${geometryField("width")}${geometryField("height")}
		</div></fieldset>
		<footer>
			<button type="button" id="chart-remove">Remove chart</button>
			<button type="button" id="chart-cancel">Cancel</button>
			<button type="submit">Apply</button>
		</footer>
	</form>
</dialog>`;

function geometryField(key: GeometryKey) {
	const { label, max } = geometry[key];
	return `<label>${label} <input name="${key}" type="number" max="${max}" step="1" required></label>`;
}

function showGeometry(
	card: HTMLElement,
	chart: Pick<OsWorkbookChart, GeometryKey>,
) {
	card.style.left = `${chart.x}px`;
	card.style.top = `${chart.y}px`;
	card.style.width = `${chart.width}px`;
	card.style.height = `${chart.height}px`;
}

function chartDragger(
	handle: HTMLElement,
	card: HTMLElement,
	chart: OsWorkbookChart,
	keys: readonly [GeometryKey, GeometryKey],
	update: (changes: Partial<OsWorkbookChart>) => void,
) {
	handle.onpointerdown = (start) => {
		if (!start.isPrimary || start.button !== 0 || !handle.isConnected) return;
		start.preventDefault();
		const pointer = start.pointerId;
		const [horizontal, vertical] = keys;
		const clamp = (key: GeometryKey, delta: number) =>
			Math.max(
				minGeometry(key, chart),
				Math.min(geometry[key].max, Math.round(chart[key] + delta)),
			);
		const changes = (event: PointerEvent) => ({
			[horizontal]: clamp(horizontal, event.clientX - start.clientX),
			[vertical]: clamp(vertical, event.clientY - start.clientY),
		});
		handle.setPointerCapture(pointer);
		const drag = new AbortController();
		const options = { signal: drag.signal };
		handle.addEventListener(
			"pointermove",
			(event) => {
				if (event.pointerId === pointer)
					showGeometry(card, { ...chart, ...changes(event) });
			},
			options,
		);
		handle.addEventListener(
			"pointerup",
			(event) => {
				if (event.pointerId !== pointer) return;
				drag.abort();
				const next = changes(event);
				if (
					next[horizontal] !== chart[horizontal] ||
					next[vertical] !== chart[vertical]
				)
					update(next);
			},
			options,
		);
		handle.addEventListener(
			"lostpointercapture",
			(event) => {
				if (event.pointerId !== pointer) return;
				drag.abort();
				showGeometry(card, chart);
			},
			options,
		);
	};
}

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
	const { state, chartLayer, grid, table, q, sheet, bounds } = ctx;
	// Read sync callbacks when invoked; they are created after this module.
	const workbook: ChartsContext["workbook"] = (change) => ctx.workbook(change);
	const dialog = q<HTMLDialogElement>("#chart-settings");
	const form = q<HTMLFormElement>("#chart-settings form");
	const field = <
		T extends HTMLInputElement | HTMLSelectElement = HTMLInputElement,
	>(
		name: string,
	) => form.elements.namedItem(name) as T;
	const rangeField = field("range");
	const rangeError = q("#chart-range-error");
	q("#chart-cancel").onclick = () => dialog.close();
	const titleField = field("title");
	const checkboxFields = [
		"firstRowHeaders",
		"firstColLabels",
		"legend",
	] as const;
	function openSettings(
		chart: OsWorkbookChart,
		update: (changes: Partial<OsWorkbookChart>) => void,
		remove: () => void,
	) {
		titleField.value = chart.title;
		rangeField.value = chart.range;
		const settingsButton = () =>
			chartLayer.querySelector<HTMLButtonElement>(
				`[data-chart="${CSS.escape(chart.id)}"] .chart-settings-button`,
			);
		dialog.onclose = () => {
			if (
				!dialog.open &&
				!chartLayer.contains(document.activeElement) &&
				document.activeElement === document.body
			)
				settingsButton()?.focus({ preventScroll: true });
		};
		for (const key of checkboxFields) field(key).checked = chart[key];
		const typeField = field<HTMLSelectElement>("type");
		typeField.value = chart.type;
		for (const key of geometryKeys) {
			const input = field(key);
			input.min = String(minGeometry(key, chart));
			input.value = String(chart[key]);
		}
		const clearError = () => {
			rangeError.hidden = true;
			rangeField.removeAttribute("aria-invalid");
		};
		clearError();
		rangeField.oninput = clearError;
		q("#chart-remove").onclick = () => {
			dialog.close();
			remove();
			table.focus({ preventScroll: true });
		};
		form.onsubmit = (event) => {
			event.preventDefault();
			const changes: Partial<OsWorkbookChart> = {};
			if (titleField.value !== chart.title) changes.title = titleField.value;
			if (rangeField.value !== chart.range) {
				const range = parseWorkbookRange(rangeField.value);
				if (
					!range ||
					(range.rowEnd - range.rowStart + 1) *
						(range.columnEnd - range.columnStart + 1) >
						200_000
				) {
					rangeError.textContent =
						"Enter a range on this sheet, such as A1:C10, with at most 200,000 cells.";
					rangeError.hidden = false;
					rangeField.setAttribute("aria-invalid", "true");
					rangeField.focus();
					return;
				}
				const canonical = workbookRangeText(range);
				if (canonical !== chart.range) changes.range = canonical;
			}
			if (typeField.value !== chart.type)
				changes.type = typeField.value as OsWorkbookChart["type"];
			for (const key of checkboxFields) {
				if (field(key).checked !== chart[key])
					changes[key] = field(key).checked;
			}
			for (const key of geometryKeys) {
				const value = field(key).valueAsNumber;
				if (value !== chart[key]) changes[key] = value;
			}
			dialog.close();
			if (Object.keys(changes).length) update(changes);
			const button = settingsButton();
			button?.focus({ preventScroll: true });
			if (changes.x !== undefined || changes.y !== undefined)
				button?.scrollIntoView({ block: "nearest", inline: "nearest" });
		};
		dialog.showModal();
	}
	function renderCharts() {
		const active = document.activeElement;
		const focusedCard = active?.closest<HTMLElement>(".sheet-chart");
		chartLayer.replaceChildren();
		if (!state.draft) return;
		const current = sheet();
		const editable = ctx.editable();
		for (const chart of current.charts ?? []) {
			const card = document.createElement("section");
			card.className = "sheet-chart";
			card.dataset.chart = chart.id;
			showGeometry(card, chart);
			card.setAttribute("aria-label", chart.title || "Spreadsheet chart");
			card.tabIndex = 0;
			for (const event of ["mousedown", "click", "dblclick", "contextmenu"])
				card.addEventListener(event, (e) => e.stopPropagation());
			card.onkeydown = (event) => {
				if (
					!(event.metaKey || event.ctrlKey) ||
					event.altKey ||
					event.key.toLowerCase() !== "z"
				)
					return;
				event.preventDefault();
				q<HTMLButtonElement>(event.shiftKey ? "#redo" : "#undo").click();
			};

			const header = document.createElement("header");
			const title = document.createElement("strong");
			title.textContent = chart.title || chart.range;
			const settingsButton = document.createElement("button");
			settingsButton.type = "button";
			settingsButton.className = "chart-settings-button";
			settingsButton.textContent = "Settings";
			settingsButton.setAttribute("aria-label", "Chart settings");
			settingsButton.setAttribute("aria-haspopup", "dialog");
			const changeChart = (
				change: (chart: OsWorkbookChart) => OsWorkbookChart[],
			) => {
				if (
					!ctx.editable() ||
					sheet().id !== current.id ||
					!sheet().charts?.some((saved) => saved.id === chart.id)
				)
					return;
				workbook((value) => ({
					...value,
					sheets: value.sheets.map((item) =>
						item.id === current.id
							? {
									...item,
									charts: (item.charts ?? []).flatMap((saved) =>
										saved.id === chart.id ? change(saved) : [saved],
									),
								}
							: item,
					),
				}));
			};
			const update = (changes: Partial<OsWorkbookChart>) =>
				changeChart((saved) => [{ ...saved, ...changes }]);
			const resize = document.createElement("span");
			resize.className = "chart-resize";
			resize.title =
				"Drag to resize. You can also set the size in Chart settings.";
			resize.setAttribute("aria-hidden", "true");
			settingsButton.onclick = () =>
				openSettings(chart, update, () => changeChart(() => []));
			if (editable) {
				title.className = "chart-move";
				title.title =
					"Drag to move. You can also set the position in Chart settings.";
				chartDragger(title, card, chart, ["x", "y"], update);
				chartDragger(resize, card, chart, ["width", "height"], update);
			}
			const copy = document.createElement("button");
			copy.type = "button";
			copy.className = "chart-copy";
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
					ctx.note("This chart has no values or is too large to copy.", true);
					return;
				}
				const text = chart.title || "Sheet chart";
				try {
					if (event?.clipboardData)
						setSheetClipboard(event.clipboardData, text, { source, values });
					else await writeSheetClipboard(text, { source, values });
					ctx.note(
						"Chart copied. Paste in Docs for a snapshot, or in Slides.",
						false,
						5000,
					);
				} catch {
					ctx.note("The chart could not be copied.", true);
				}
			};
			copy.onclick = () => void copyChart();
			card.addEventListener("copy", (event) => {
				if (event.target === card) void copyChart(event);
			});
			if (editable) header.append(settingsButton);
			header.append(title, copy);
			const graphic = document.createElement("div");
			graphic.innerHTML = chartSvg(chart, chartData(current, chart));
			card.append(header, graphic);
			if (editable) card.append(resize);
			chartLayer.append(card);
			if (chart.id === focusedCard?.dataset.chart) {
				const target =
					active?.classList.contains("chart-settings-button") && editable
						? settingsButton
						: active?.classList.contains("chart-copy")
							? copy
							: card;
				target.focus({ preventScroll: true });
			}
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
