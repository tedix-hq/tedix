import { Buffer } from "node:buffer";
import type { OsOutputContent } from "../schemas/os-output-content";
import type { OsSheetChartSnapshot } from "../schemas/os-output-presentation";
import { OS_OUTPUT_ASSET_MAX_BYTES } from "./os-output-assets";
import { chartData, chartSvg } from "./os-workbook-charts";

export async function renderSheetChartSnapshot(
	content: OsOutputContent,
	sheetId: string,
	chartId: string,
): Promise<OsSheetChartSnapshot | null> {
	if (content.kind !== "sheet") return null;
	const original = content.workbook.sheets.find(
		(sheet) => sheet.id === sheetId,
	);
	const chart = original?.charts?.find((entry) => entry.id === chartId);
	if (!chart) return null;
	const { evaluateWorkbook } = await import("./workbook-formulas");
	const sheet = evaluateWorkbook(content.workbook).sheets.find(
		(entry) => entry.id === sheetId,
	)!;
	const data = chartData(sheet, chart);
	if (!data) return null;
	const svg = Buffer.from(chartSvg(chart, data, true));
	if (svg.byteLength > OS_OUTPUT_ASSET_MAX_BYTES) return null;
	return {
		src: `data:image/svg+xml;base64,${svg.toString("base64")}`,
		text: chart.title || "Sheet chart",
	};
}
