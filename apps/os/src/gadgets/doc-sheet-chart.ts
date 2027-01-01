import {
	OsSlideSheetSourceSchema,
	OsSlideSheetValuesSchema,
	type OsSlideChart,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { chartSvg } from "@tedix/api-contract/utils/os-workbook-charts";
import { readSheetClipboard } from "./office-sheet-clipboard";

export function pastedSheetChart(clipboard: DataTransfer) {
	const payload = readSheetClipboard(clipboard);
	if (
		!payload ||
		typeof payload !== "object" ||
		!("source" in payload) ||
		!("values" in payload)
	)
		return undefined;
	const source = OsSlideSheetSourceSchema.safeParse(payload.source);
	if (!source.success || source.data.kind !== "chart") return undefined;
	const values = OsSlideSheetValuesSchema.safeParse(payload.values);
	return values.success && values.data.kind === "chart"
		? values.data.chart
		: undefined;
}

export async function storeChartSnapshot(
	chart: OsSlideChart,
	storeImage: (dataUrl: string) => Promise<string>,
) {
	// Lay out labels at a phone-sized width and rasterize at 3× for sharp text.
	const width = 320;
	const height = 240;
	const template = document.createElement("template");
	template.innerHTML = chartSvg(
		{ ...chart, width: width + 24, height: height + 66 },
		chart,
	);
	const svg = template.content.firstElementChild!;
	svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
	svg.setAttribute("width", String(width * 3));
	svg.setAttribute("height", String(height * 3));
	svg.setAttribute("color", "#172033");
	svg.setAttribute("font-family", "Arial, sans-serif");
	const image = new Image();
	image.src = `data:image/svg+xml,${encodeURIComponent(svg.outerHTML)}`;
	await image.decode();

	const canvas = document.createElement("canvas");
	canvas.width = width * 3;
	canvas.height = height * 3;
	const context = canvas.getContext("2d");
	if (!context) throw new Error("This browser cannot create a chart picture.");
	context.fillStyle = "#ffffff";
	context.fillRect(0, 0, canvas.width, canvas.height);
	context.drawImage(image, 0, 0, canvas.width, canvas.height);
	return storeImage(canvas.toDataURL("image/png"));
}
