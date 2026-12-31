import type {
	OsPresentationElement,
	OsSheetChartSnapshot,
	OsSheetChartSource,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { OS_SLIDE_MAX_ELEMENTS } from "@tedix/api-contract/utils/os-output-limits";
import { errorMessage } from "@tedix/worker-kit/error-message";
import type { SlidesContext } from "./slides-context";
import { newSlideElement } from "./slides-engine";

type ChartChoice = Omit<OsSheetChartSource, "outputId"> & { label: string };

export function createSlidesSheetCharts(
	ctx: SlidesContext,
	storeImage: (source: string) => Promise<string>,
	enabled: boolean,
) {
	const { bridge, find, button } = ctx;
	const trigger = button("insert-sheet-chart");
	const dialog = find<HTMLDialogElement>("#sheet-chart-picker");
	const files = find<HTMLSelectElement>("#sheet-chart-file");
	const choices = find<HTMLSelectElement>("#sheet-chart-choice");
	const status = find("#sheet-chart-status");
	const insert = button("add-sheet-chart");
	const cancel = button("cancel-sheet-chart");
	let generation = 0;
	let targetSlide: string | undefined;
	let charts: ChartChoice[] = [];
	let refreshing = false;
	const canWrite = () => !ctx.state.destroyed && ctx.canWrite();

	// A closed or reopened picker must ignore the old read.
	const current = (request: number) => dialog.open && generation === request;
	const setOptions = (
		select: HTMLSelectElement,
		placeholder: string,
		options: Array<[string, string]> = [],
	) => {
		const entries: Array<[string, string]> = [["", placeholder], ...options];
		select.replaceChildren(
			...entries.map(([value, label]) => {
				const option = document.createElement("option");
				option.value = value;
				option.textContent = label;
				return option;
			}),
		);
		select.disabled = !options.length;
	};
	const snapshot = async (source: OsSheetChartSource) => {
		const chart = await bridge.call<OsSheetChartSnapshot | null>(
			"slides.sheetChart.snapshot",
			source,
		);
		if (!chart)
			throw new Error("This chart is missing or has no values to show.");
		return chart;
	};

	trigger.hidden = !enabled;
	trigger.disabled = !enabled;
	trigger.toggleAttribute("data-unavailable", !enabled);
	trigger.onclick = async () => {
		if (!enabled || !canWrite() || dialog.open) return;
		const request = ++generation;
		targetSlide = ctx.active()?.id;
		setOptions(files, "Choose a Sheet file");
		setOptions(choices, "Choose a chart");
		insert.disabled = true;
		status.textContent = "Finding Sheet files…";
		dialog.showModal();
		try {
			const accessible = await bridge.call<
				Array<{ id: string; title: string }>
			>("slides.sheetChart.sheets");
			if (!current(request)) return;
			setOptions(
				files,
				"Choose a Sheet file",
				accessible.map(({ id, title }) => [id, title]),
			);
			status.textContent = accessible.length
				? ""
				: "This workspace has no Sheet you can use yet. Create one under Files, add a chart to it, then come back here.";
			if (accessible.length) files.focus();
			// Nothing to choose between: go straight to its charts.
			if (accessible.length === 1) {
				files.value = accessible[0]!.id;
				void showCharts();
			}
		} catch (error) {
			if (current(request)) status.textContent = errorMessage(error);
		}
	};
	async function showCharts() {
		const request = ++generation;
		charts = [];
		insert.disabled = true;
		setOptions(choices, "Choose a chart");
		status.textContent = "";
		if (!files.value) return;
		status.textContent = "Finding charts…";
		try {
			const found = await bridge.call<ChartChoice[]>(
				"slides.sheetChart.charts",
				files.value,
			);
			if (!current(request)) return;
			charts = found;
			setOptions(
				choices,
				"Choose a chart",
				found.map(({ label }, index) => [String(index), label]),
			);
			status.textContent = found.length
				? ""
				: "This Sheet has no chart yet. Open it, select the cells and choose More actions > Add a chart for the selection.";
			if (found.length === 1) {
				choices.value = "0";
				insert.disabled = false;
				insert.focus();
			}
		} catch (error) {
			if (current(request)) status.textContent = errorMessage(error);
		}
	}
	files.onchange = () => void showCharts();
	choices.onchange = () => {
		insert.disabled = !choices.value;
	};
	cancel.onclick = () => dialog.close();
	dialog.onclose = () => ctx.button("insert").focus({ preventScroll: true });
	insert.onclick = async () => {
		const chosen = choices.value && charts[Number(choices.value)];
		if (!chosen || !canWrite()) return;
		const request = ++generation;
		const { sheetId, chartId } = chosen;
		const source = { outputId: files.value, sheetId, chartId };
		files.disabled = choices.disabled = insert.disabled = true;
		status.textContent = "Inserting chart…";
		try {
			const chart = await snapshot(source);
			if (!current(request)) return;
			const src = await storeImage(chart.src);
			if (!current(request)) return;
			const slide = ctx.active();
			if (
				!canWrite() ||
				slide?.id !== targetSlide ||
				!slide ||
				slide.elements.length >= OS_SLIDE_MAX_ELEMENTS
			)
				throw new Error("This slide is no longer available for insertion.");
			ctx.addElement(
				ctx.placeFreely({
					...newSlideElement("svg", 0),
					x: 120,
					y: 160,
					width: 960,
					height: 480,
					src,
					text: chart.text,
					props: { sheetChart: source },
					style: { fit: "contain" },
				}),
			);
			dialog.close();
		} catch (error) {
			if (!current(request)) return;
			status.textContent = errorMessage(error);
			files.disabled = choices.disabled = insert.disabled = false;
		}
	};

	async function refresh(element: OsPresentationElement) {
		const source = element.props?.sheetChart;
		const slideId = ctx.active()?.id;
		if (!source || !canWrite() || refreshing) return;
		refreshing = true;
		ctx.message("Refreshing chart…");
		try {
			const chart = await snapshot(source);
			if (!canWrite()) return;
			const src = await storeImage(chart.src);
			const slide = ctx.active();
			const latest = slide?.elements.find((entry) => entry.id === element.id);
			if (!canWrite()) return;
			const link = latest?.props?.sheetChart;
			if (
				slide?.id !== slideId ||
				!latest ||
				latest.src !== element.src ||
				link?.outputId !== source.outputId ||
				link.sheetId !== source.sheetId ||
				link.chartId !== source.chartId
			) {
				ctx.message("The chart changed while refreshing.", true, 5000);
				return;
			}
			if (latest.src !== src || latest.text !== chart.text)
				ctx.mutate(() =>
					ctx.updateElement({ ...latest, src, text: chart.text }),
				);
			ctx.message("Chart refreshed.", false, 4000);
		} catch (error) {
			if (canWrite())
				ctx.message(
					`The chart could not be refreshed. ${errorMessage(error)}`,
					true,
					6000,
				);
		} finally {
			refreshing = false;
		}
	}

	return {
		refresh: enabled ? refresh : undefined,
		dispose() {
			dialog.onclose = null;
			if (dialog.open) dialog.close();
		},
	};
}
