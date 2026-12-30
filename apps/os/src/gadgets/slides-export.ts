import type { SlidesClientBridge } from "./slides-context";
import type {
	OsPresentationDeck,
	OsSlideSheetView,
} from "@tedix/api-contract/schemas/os-output-presentation";

export const EXPORTS = [
	["pptx", "PowerPoint"],
	["pdf", "PDF"],
	["html", "HTML"],
	["outline", "Outline"],
] as const;

export type SlidesExportFormat = (typeof EXPORTS)[number][0];

export function shownSheetValues(
	saved: OsPresentationDeck,
	shown: OsPresentationDeck,
): OsSlideSheetView {
	const values: OsSlideSheetView = [];
	const original = new Map(saved.slides.map((slide) => [slide.id, slide]));
	for (const slide of shown.slides) {
		const elements = new Map(
			original.get(slide.id)?.elements.map((element) => [element.id, element]),
		);
		for (const element of slide.elements) {
			const old = elements.get(element.id);
			if (!element.props?.sheetSource || !old?.props?.sheetSource) continue;
			const { chart, rows } = element.props;
			const point = { slideId: slide.id, elementId: element.id };
			if (chart && JSON.stringify(chart) !== JSON.stringify(old.props.chart))
				values.push({ ...point, values: { kind: "chart", chart } });
			if (rows && JSON.stringify(rows) !== JSON.stringify(old.props.rows))
				values.push({ ...point, values: { kind: "table", rows } });
		}
	}
	return values;
}

export async function exportSlides(
	bridge: SlidesClientBridge,
	slot: string,
	format: SlidesExportFormat,
	expectedRevision: number,
	linkedSheetView?: OsSlideSheetView,
	downloadName?: string,
) {
	if (format === "outline") {
		const result = await bridge.call<{
			title: string;
			mimeType: string;
			text: string;
		}>("app.call", { method: "exportOutline", args: [{}] });
		await bridge.call("app.download", {
			filename: `${result.title.replace(/[\\/:*?"<>|]/g, "_")}.md`,
			mimeType: result.mimeType,
			text: result.text,
		});
	} else {
		await bridge.call("app.exportOutput", {
			slot,
			format,
			expectedRevision,
			...(linkedSheetView?.length ? { linkedSheetView } : {}),
			...(format === "pdf" && downloadName ? { downloadName } : {}),
		});
	}
}
