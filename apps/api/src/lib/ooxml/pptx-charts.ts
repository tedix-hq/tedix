import type {
	OsPresentationElement,
	OsSlideChart,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { chartXml, CHART_NS } from "./xlsx-charts";
import { projectWorkbook } from "@tedix/api-contract/utils/os-output-content";
import { columnName, normalizeSheets } from "./xlsx-sheet-model";
import { buildXlsx } from "./xlsx";
import { relationships, xmlPart } from "./zip";

const REL_NS =
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export function pptxChartFrame(
	element: OsPresentationElement,
	id: number,
	relId: string,
	emuPerPixel: number,
) {
	const emu = (value: number) => Math.round(value * emuPerPixel);
	const rotation = element.style.rotation
		? ` rot="${Math.round(element.style.rotation * 60_000)}"`
		: "";
	return (
		`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Chart ${id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
		`<p:xfrm${rotation}><a:off x="${emu(element.x)}" y="${emu(element.y)}"/><a:ext cx="${emu(element.width)}" cy="${emu(element.height)}"/></p:xfrm>` +
		`<a:graphic><a:graphicData uri="${CHART_NS}"><c:chart xmlns:c="${CHART_NS}" r:id="${relId}"/></a:graphicData></a:graphic></p:graphicFrame>`
	);
}

export async function pptxChartParts(chart: OsSlideChart, name: string) {
	const { categories, series, ...options } = chart;
	const rows = [
		["Category", ...series.map((item) => item.name)],
		...categories.map((category, index) => [
			category,
			...series.map((item) => item.values[index]!),
		]),
	];
	const content = projectWorkbook({
		activeSheetId: "chart-data",
		sheets: [
			{
				id: "chart-data",
				name: "Chart Data",
				columns: rows[0]!.map((_, index) => ({
					id: `column-${index + 1}`,
					label: columnName(index),
					gridLabel: true,
					width: 120,
				})),
				rows: rows.map((row) => row.map((value) => ({ input: "", value }))),
				frozenRows: 0,
				frozenColumns: 0,
			},
		],
	});
	const [sheet] = normalizeSheets(content);
	return [
		xmlPart(
			`ppt/charts/${name}.xml`,
			chartXml(
				sheet!,
				{
					...options,
					id: name,
					range: `A1:${columnName(series.length)}${rows.length}`,
					firstColLabels: true,
					firstRowHeaders: true,
					x: 0,
					y: 0,
					width: 520,
					height: 320,
				},
				"rId1",
			),
		),
		xmlPart(
			`ppt/charts/_rels/${name}.xml.rels`,
			relationships([
				{
					id: "rId1",
					type: `${REL_NS}/package`,
					target: `../embeddings/${name}.xlsx`,
				},
			]),
		),
		{ name: `ppt/embeddings/${name}.xlsx`, data: await buildXlsx(content) },
	];
}
