/**
 * `.xlsx` (SpreadsheetML) written straight from a sheet output's content model.
 *
 * The point of this path is that a spreadsheet leaves Tedix as a spreadsheet:
 * typed cells, the author's formulas, every sheet of a workbook, its frozen
 * panes and its column widths. A screenshot or a printed page carries none of
 * that, which is why the export cannot go through Browser Rendering.
 */

import { refreshWorkbookDisplayCaches } from "@tedix/api-contract/utils/workbook-formulas";
import { decodeOsExportImage } from "../os-export-images";
import type { OsOutputCommentThread } from "@tedix/api-contract/schemas/os-output-comments";
import { xlsxCommentParts } from "./xlsx-comments";
import { chartXml, drawingXml } from "./xlsx-charts";
import { MAIN_NS, REL_NS } from "./xlsx-namespaces";
import { normalizeSheets, type SheetContent } from "./xlsx-sheet-model";
import { StyleTable } from "./xlsx-styles";
import { worksheetXml } from "./xlsx-worksheet";
import { createZip, relationships, xmlEscape, xmlPart } from "./zip";

/** Build the `.xlsx` bytes for a sheet output's current revision. */
export async function buildXlsx(content: SheetContent): Promise<Uint8Array> {
	return (await buildXlsxWithComments(content, [])).bytes;
}

export async function buildXlsxWithComments(
	content: SheetContent,
	threads: readonly OsOutputCommentThread[],
) {
	const sheets = normalizeSheets(
		content.workbook
			? { ...content, workbook: refreshWorkbookDisplayCaches(content.workbook) }
			: content,
	);
	const styles = new StyleTable(content.workbook ?? {});
	const headerRows = new Map(
		sheets.map((sheet) => [
			sheet.name.toLowerCase(),
			sheet.headers.length > 0 ? 1 : 0,
		]),
	);
	let drawingIndex = 0;
	let chartIndex = 0;
	const media = new Map<
		string,
		{ name: string; type: string; data: Uint8Array }
	>();
	const drawings = sheets.map((sheet, sheetIndex) => {
		if (!sheet.charts.length && !sheet.pictures?.length) return null;
		const index = ++drawingIndex;
		const parts = sheet.charts.map((chart) => ({
			id: ++chartIndex,
			chart,
		}));
		const pictures = (sheet.pictures ?? []).map(({ src }) => {
			let image = media.get(src);
			if (!image) {
				const { type, bytes } = decodeOsExportImage(src);
				image = {
					name: `image${media.size + 1}.${type.split("/")[1]}`,
					type,
					data: bytes,
				};
				media.set(src, image);
			}
			return image;
		});
		return { index, parts, pictures, sheetIndex };
	});
	const comments = xlsxCommentParts(
		content,
		sheets.map(({ headers }) => (headers.length ? 1 : 0)),
		threads,
	);
	const worksheets = sheets.map((sheet, index) =>
		worksheetXml(
			sheet,
			styles,
			headerRows,
			drawings[index] !== null,
			comments.sheets.has(index),
		),
	);

	const sheetOverrides = sheets
		.map(
			(_sheet, index) =>
				`<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
		)
		.join("");
	const drawingOverrides = drawings
		.filter((drawing): drawing is NonNullable<typeof drawing> => !!drawing)
		.map(
			(drawing) =>
				`<Override PartName="/xl/drawings/drawing${drawing.index}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`,
		)
		.join("");
	const chartOverrides = Array.from(
		{ length: chartIndex },
		(_, index) =>
			`<Override PartName="/xl/charts/chart${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
	).join("");

	const workbookRels = relationships([
		...(comments.people ? [comments.people.rel] : []),
		...sheets.map((_sheet, index) => ({
			id: `rId${index + 1}`,
			type: `${REL_NS}/worksheet`,
			target: `worksheets/sheet${index + 1}.xml`,
		})),
		{
			id: `rId${sheets.length + 1}`,
			type: `${REL_NS}/styles`,
			target: "styles.xml",
		},
	]);

	const workbook =
		`<workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">` +
		`<workbookPr/><bookViews><workbookView activeTab="${Math.max(
			0,
			sheets.findIndex((sheet) => !sheet.hidden),
		)}"/></bookViews>` +
		`<sheets>${sheets
			.map(
				(sheet, index) =>
					`<sheet name="${xmlEscape(sheet.name)}" sheetId="${index + 1}"${sheet.hidden ? ` state="${sheet.hidden}"` : ""} r:id="rId${index + 1}"/>`,
			)
			.join("")}</sheets>` +
		"</workbook>";
	const worksheetRels = worksheets.flatMap(({ linkRelationships }, index) => {
		const drawing = drawings[index];
		const entries = [
			...linkRelationships,
			...(comments.sheets.get(index)?.rels ?? []),
			...(drawing
				? [
						{
							id: "rId1",
							type: `${REL_NS}/drawing`,
							target: `../drawings/drawing${drawing.index}.xml`,
						},
					]
				: []),
		];
		return entries.length
			? [
					xmlPart(
						`xl/worksheets/_rels/sheet${index + 1}.xml.rels`,
						relationships(entries),
					),
				]
			: [];
	});
	const drawingEntries = drawings.flatMap((drawing) => {
		if (!drawing) return [];
		const parts = drawing.parts;
		return [
			xmlPart(
				`xl/drawings/drawing${drawing.index}.xml`,
				drawingXml(sheets[drawing.sheetIndex]!, parts),
			),
			xmlPart(
				`xl/drawings/_rels/drawing${drawing.index}.xml.rels`,
				relationships([
					...parts.map((part, index) => ({
						id: `rId${index + 1}`,
						type: `${REL_NS}/chart`,
						target: `../charts/chart${part.id}.xml`,
					})),
					...drawing.pictures.map((image, index) => ({
						id: `rId${parts.length + index + 1}`,
						type: `${REL_NS}/image`,
						target: `../media/${image.name}`,
					})),
				]),
			),
			...parts.map((part) =>
				xmlPart(
					`xl/charts/chart${part.id}.xml`,
					chartXml(sheets[drawing.sheetIndex]!, part.chart),
				),
			),
		];
	});

	const bytes = await createZip([
		xmlPart(
			"[Content_Types].xml",
			'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
				'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
				'<Default Extension="xml" ContentType="application/xml"/>' +
				[...new Set([...media.values()].map(({ type }) => type))]
					.map(
						(type) =>
							`<Default Extension="${type.split("/")[1]}" ContentType="${type}"/>`,
					)
					.join("") +
				'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
				(comments.people?.types ?? "") +
				[...comments.sheets.values()]
					.map(({ overrides }) => overrides)
					.join("") +
				sheetOverrides +
				drawingOverrides +
				chartOverrides +
				'<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
				"</Types>",
		),
		xmlPart(
			"_rels/.rels",
			relationships([
				{
					id: "rId1",
					type: `${REL_NS}/officeDocument`,
					target: "xl/workbook.xml",
				},
			]),
		),
		xmlPart("xl/workbook.xml", workbook),
		xmlPart("xl/_rels/workbook.xml.rels", workbookRels),
		xmlPart("xl/styles.xml", styles.render()),
		...worksheets.map(({ xml }, index) =>
			xmlPart(`xl/worksheets/sheet${index + 1}.xml`, xml),
		),
		...worksheetRels,
		...drawingEntries,
		...[...media.values()].map(({ name, data }) => ({
			name: `xl/media/${name}`,
			data,
		})),
		...(comments.people ? [comments.people.part] : []),
		...[...comments.sheets.values()].flatMap(({ parts }) => parts),
	]);
	return { bytes, commentCounts: comments.counts };
}
