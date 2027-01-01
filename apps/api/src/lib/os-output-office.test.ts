import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	OsPresentationPatchOpSchema,
	type OsPresentationElement,
} from "@tedix/api-contract/schemas/os-output-presentation";
import {
	OsWorkbookChartSchema,
	OsWorkbookPivotSchema,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { OS_SLIDE_TABLE_MAX_COLUMNS } from "@tedix/api-contract/utils/os-output-limits";
import { applyDocumentBlockPatch } from "@tedix/api-contract/utils/document-patch";
import { officeExtractBlocks } from "@tedix/api-contract/utils/office-file-blocks";
import { readOfficeFile } from "@tedix/api-contract/utils/office-file-read";
import {
	passageAt,
	passageTextOf,
} from "@tedix/api-contract/utils/text-passage";
import { applyPresentationPatch } from "@tedix/api-contract/utils/presentation-patch";
import {
	documentFields,
	fillDocumentFields,
	readableDocument,
} from "@tedix/api-contract/utils/os-document-template";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { projectWorkbook } from "@tedix/api-contract/utils/workbook-literals";
import { filteredRows } from "@tedix/api-contract/utils/workbook-filter";
import { editSheetVisibility } from "@tedix/api-contract/utils/workbook-visibility";
import { normalizeOsOutputInput } from "@tedix/api-contract/utils/os-output-input";
import { evaluateWorkbook } from "@tedix/api-contract/utils/workbook-formulas";
import { keepUncalculatedValues } from "@tedix/api-contract/utils/workbook-uncalculated";
import { XMLParser } from "fast-xml-parser";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vite-plus/test";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
import { savedText } from "@tedix/document-model/saved";
import { documentSchema } from "@tedix/document-model/schema";
import { suggestionsIn } from "@tedix/document-model/suggestions";
import { trackedWordCopy } from "@tedix/document-model/office-word-suggestions";
import { editableCopyContent } from "@tedix/document-model/office-file-copy";
import {
	deleteRows,
	insertRows,
} from "../../../os/src/lib/workbook-rows-columns";
import { sortRange } from "../../../os/src/lib/workbook-sort-fill";
import { workbookCellLink } from "@tedix/api-contract/utils/workbook-links";
import type { OsOutputCommentThread } from "@tedix/api-contract/schemas/os-output-comments";
import { buildDocx } from "./ooxml/docx";
import { WORD_NS } from "./ooxml/docx-package-types";
import { createZip, xmlPart } from "./ooxml/zip";
import { renderOsOutputHtml } from "./os-output-html";
import { buildOsSheetCsv } from "./os-output-csv";
import { sharedSheetContent } from "./os-share-sheet";
import { buildOsOutputOfficeExport } from "./os-output-office";
import { renderSheetChartSnapshot } from "@tedix/api-contract/utils/os-sheet-chart-snapshot";
import { chartData } from "@tedix/api-contract/utils/os-workbook-charts";

const parser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: "@",
	isArray: (name) => ["c", "Relationship", "Override"].includes(name),
	parseTagValue: false,
	trimValues: false,
});

const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";

it("exports the column labels as the XLSX filter header and hides the first data row", async () => {
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: ["Date", "Status", "Amount", "Name"],
		rows: [
			["2026-12-31", "Paid", 99, "Oak"],
			["2027-01-01", "Unpaid", 20, "Ash"],
		],
	});
	workbook.sheets[0]!.filter = {
		row: -1,
		endRow: 1,
		columns: [],
		criteria: { 1: ["s:Unpaid"] },
		rowOrder: [0, 1],
		sort: null,
	};
	const content = projectWorkbook(workbook);
	const parts = unzipSync(
		await buildOsOutputOfficeExport("xlsx", content, "Invoices"),
	);
	const sheet = readPart(parts, "xl/worksheets/sheet1.xml").worksheet;
	expect(sheet.autoFilter["@ref"]).toBe("A1:D3");
	expect(sheet.sheetData.row[0]).not.toHaveProperty("@hidden");
	expect(sheet.sheetData.row[1]).toMatchObject({ "@r": "2", "@hidden": "1" });
	expect(sheet.sheetData.row[2]).not.toHaveProperty("@hidden");
	const csv = await buildOsSheetCsv(content);
	expect(strFromU8(csv.bytes)).toBe(
		"Date,Status,Amount,Name\r\n2027-01-01,Unpaid,20,Ash\r\n",
	);
	const html = renderOsOutputHtml(
		{ kind: "sheet", title: "Invoices" },
		{ revision: 1, content },
	);
	expect(html).toContain("<th>Status</th>");
	expect(html).toContain("Ash");
	expect(html).not.toContain("Oak");
});

it("keeps an embedded Excel picture at its cell through a copy, edit and export", async () => {
	const media = Uint8Array.from(atob(PNG.split(",")[1]!), (byte) =>
		byte.charCodeAt(0),
	);
	const imageShape = (alt: string, crop = "") =>
		`<xdr:pic><xdr:nvPicPr><xdr:cNvPr descr="${alt}"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="photo"/>${crop}</xdr:blipFill></xdr:pic>`;
	const from =
		"<xdr:from><xdr:col>1</xdr:col><xdr:colOff>66675</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>28575</xdr:rowOff></xdr:from>";
	const to =
		"<xdr:to><xdr:col>2</xdr:col><xdr:colOff>19050</xdr:colOff><xdr:row>3</xdr:row><xdr:rowOff>9525</xdr:rowOff></xdr:to>";
	const original = await createZip([
		xmlPart(
			"xl/workbook.xml",
			'<workbook><sheets><sheet name="Alder Cafe" r:id="rId1"/></sheets></workbook>',
		),
		xmlPart(
			"xl/_rels/workbook.xml.rels",
			'<Relationships><Relationship Id="rId1" Type="sheet/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
		),
		xmlPart(
			"xl/worksheets/sheet1.xml",
			'<worksheet><cols><col min="2" max="2" width="15"/></cols><sheetData><row r="1"><c r="A1"><v>12</v></c></row></sheetData><drawing r:id="drawing"/></worksheet>',
		),
		xmlPart(
			"xl/worksheets/_rels/sheet1.xml.rels",
			'<Relationships><Relationship Id="drawing" Type="sheet/drawing" Target="../drawings/drawing1.xml"/></Relationships>',
		),
		xmlPart(
			"xl/drawings/drawing1.xml",
			`<xdr:wsDr><xdr:twoCellAnchor>${from}${to}${imageShape("Alder Cafe logo")}</xdr:twoCellAnchor><xdr:twoCellAnchor>${from}${to}${imageShape("Cropped logo", '<a:srcRect l="1000"/>')}</xdr:twoCellAnchor></xdr:wsDr>`,
		),
		xmlPart(
			"xl/drawings/_rels/drawing1.xml.rels",
			'<Relationships><Relationship Id="photo" Type="sheet/image" Target="../media/logo.png"/></Relationships>',
		),
		{ name: "xl/media/logo.png", data: media },
	]);
	const imported = await readOfficeFile(original, "xlsx", {
		forEditableCopy: true,
	});
	if (imported.kind !== "sheet") throw new Error("Expected an Excel sheet");
	const picture = {
		src: PNG,
		alt: "Alder Cafe logo",
		row: 1,
		column: 1,
		rowOffset: 3,
		columnOffset: 7,
		width: 100,
		height: 38,
	};
	expect(imported.sheets[0]?.pictures).toEqual([picture]);
	expect(imported.copyLosses?.pictures).toBe(1);
	const copy = normalizeOsOutputInput(editableCopyContent(imported));
	if (copy.kind !== "sheet" || !copy.workbook)
		throw new Error("Expected an editable workbook");
	copy.workbook.sheets[0]!.rows[0]![0] = { input: "19", value: 19 };
	const edited = projectWorkbook(copy.workbook);
	const bytes = await buildOsOutputOfficeExport("xlsx", edited, "Alder Cafe");
	const downloaded = await readOfficeFile(bytes, "xlsx", {
		forEditableCopy: true,
	});
	expect(downloaded).toMatchObject({
		sheets: [{ pictures: [picture], rows: [[19]] }],
	});
	const html = renderOsOutputHtml(
		{ kind: "sheet", title: "Alder Cafe" },
		{ revision: 1, content: edited },
	);
	expect(html).toContain(`<img src="${PNG}" alt="Alder Cafe logo"`);
});

it.each([
	{ type: "pie", firstRowHeaders: false },
	{ type: "line", firstRowHeaders: true },
] as const)(
	"exports the refreshed five-label $type chart using only its saved slide image",
	async ({ type, firstRowHeaders }) => {
		const labels = [
			"Office & supplies",
			"Training",
			"Software",
			"Travel",
			"Equipment",
		];
		const chart = OsWorkbookChartSchema.parse({
			id: "expense-chart",
			range: firstRowHeaders ? "A1:B6" : "A1:B5",
			type,
			firstRowHeaders,
			title: "Expense totals",
		});
		const sheet = (amount: number) =>
			projectWorkbook({
				activeSheetId: "expenses",
				sheets: [
					{
						id: "expenses",
						name: "Expenses",
						columns: [
							{ id: "category", label: "Category", width: 120 },
							{ id: "amount", label: "Amount", width: 120 },
						],
						rows: [
							...(firstRowHeaders
								? [
										[
											{ input: "Category", value: "Category" },
											{ input: "Total", value: "Total" },
										],
									]
								: []),
							...labels.map((label, index) => [
								{ input: label, value: label },
								{ input: `=${amount}+${index}`, value: 0 },
							]),
						],
						charts: [chart],
					},
				],
			});
		const original = await renderSheetChartSnapshot(
			sheet(10),
			"expenses",
			chart.id,
		);
		const refreshed = await renderSheetChartSnapshot(
			sheet(25),
			"expenses",
			chart.id,
		);
		expect(original?.src).not.toBe(refreshed?.src);
		expect(refreshed).not.toBeNull();
		const sourceId = "33333333-3333-4333-8333-333333333333";
		const content = normalizeOsOutputInput({
			kind: "presentation",
			slides: [{ title: "December", bullets: [] }],
		});
		if (content.kind !== "presentation" || !content.deck)
			throw new Error("Expected a slide deck");
		content.deck.slides[0]!.elements.push({
			id: "chart",
			type: "svg",
			x: 120,
			y: 160,
			width: 960,
			height: 480,
			style: { fit: "contain" },
			...refreshed!,
			props: {
				sheetChart: {
					outputId: sourceId,
					sheetId: "expenses",
					chartId: chart.id,
				},
			},
		});
		const html = renderOsOutputHtml(
			{ title: "December", kind: "presentation" },
			{ revision: 2, createdAt: "2026-01-01T00:00:00Z", content },
		);
		expect(html).toContain(refreshed!.src);
		expect(html).toContain("object-fit: contain");
		expect(html).not.toContain(sourceId);
		const parts = unzipSync(
			await buildOsOutputOfficeExport("pptx", content, "December"),
		);
		expectPackageTargetsExist(parts);
		const svg = new TextDecoder().decode(parts["ppt/media/image1.svg"]);
		const text = svg.replace(/<\/tspan><tspan[^>]*>/g, " ");
		for (const label of labels)
			expect(text).toContain(label.replace("&", "&amp;"));
		if (firstRowHeaders) {
			expect(svg).not.toContain("Category");
			expect(svg).toContain(">Total</text>");
			expect(
				svg.match(/<polyline points="([^"]+)"/)?.[1]?.split(" "),
			).toHaveLength(5);
		}
		expect(svg).toContain('viewBox="0 0 960 500"');
		expect(svg).not.toContain(sourceId);
	},
);

// biome-ignore lint/suspicious/noExplicitAny: parsed OOXML is free-form XML.
type XmlNode = Record<string, any>;

function readPart(parts: ReturnType<typeof unzipSync>, path: string): XmlNode {
	const part = parts[path];
	if (!part) {
		throw new Error(
			`${path} missing from the package; it holds ${Object.keys(parts).sort().join(", ")}`,
		);
	}
	return parser.parse(new TextDecoder().decode(part));
}

function expectPackageTargetsExist(parts: ReturnType<typeof unzipSync>): void {
	const names = new Set(Object.keys(parts));
	const types = readPart(parts, "[Content_Types].xml");
	for (const override of types.Types.Override) {
		expect(names).toContain(override["@PartName"].replace(/^\//, ""));
	}

	for (const relPath of Object.keys(parts).filter((name) =>
		name.endsWith(".rels"),
	)) {
		const base = relPath.replace(/_rels\/[^/]+$/, "");
		const parsed = readPart(parts, relPath);
		for (const relationship of parsed.Relationships.Relationship) {
			if (relationship["@TargetMode"] === "External") continue;
			const target = new URL(
				relationship["@Target"],
				`file:///${base}`,
			).pathname.replace(/^\//, "");
			expect(names).toContain(target);
		}
	}
}

it("keeps the Summary column chart on the workbook’s original rows", async () => {
	const chart = OsWorkbookChartSchema.parse({
		id: "region-totals",
		type: "column",
		range: "A1:B3",
		title: "Summary",
		firstRowHeaders: true,
	});
	const sheet = {
		id: "summary",
		name: "Summary",
		columns: ["A", "B"].map((label) => ({
			id: label,
			label,
			gridLabel: true,
			width: 120,
		})),
		rows: [
			["Region", "Total"],
			["East", 3126250],
			["West", 9376250],
		].map((row) => row.map((value) => ({ input: "", value }))),
		charts: [chart],
		frozenRows: 0,
		frozenColumns: 0,
	};
	const bytes = await buildOsOutputOfficeExport(
		"xlsx",
		projectWorkbook({
			activeSheetId: sheet.id,
			sheets: [sheet],
		}),
		"Ledger",
	);
	const file = await readOfficeFile(bytes, "xlsx", { forEditableCopy: true });
	if (file.kind !== "sheet") throw new Error("Ledger must be a sheet");
	const plot = readPart(unzipSync(bytes), "xl/charts/chart1.xml")[
		"c:chartSpace"
	]["c:chart"]["c:plotArea"];
	expect(
		plot["c:barChart"]["c:ser"]["c:spPr"]["a:solidFill"]["a:srgbClr"]["@val"],
	).toMatch(/^[0-9A-F]{6}$/);
	expect(file.chartWarnings).toEqual([]);
	expect(file.sheets[0]?.charts).toEqual([
		expect.objectContaining({
			type: "column",
			range: "A1:B3",
			firstRowHeaders: true,
		}),
	]);
	expect(
		chartData(sheet, { ...file.sheets[0]!.charts![0]!, id: chart.id }),
	).toEqual({
		categories: ["East", "West"],
		series: [{ name: "Total", values: [3126250, 9376250] }],
	});
});

it("exports the Boats chart as a native PowerPoint chart with editable data", async () => {
	const chart = {
		type: "column",
		title: "Boats",
		xAxisTitle: "Region",
		yAxisTitle: "Count",
		legend: true,
		smooth: false,
		showValues: true,
		categories: ["East", "West"],
		series: [{ name: "Boats", values: [12, 9] }],
	};
	const content = normalizeOsOutputInput({
		kind: "presentation",
		slides: [],
		deck: {
			activeSlideId: "results",
			slides: [
				{
					id: "results",
					name: "Results",
					elements: [
						{
							id: "boats",
							type: "chart",
							x: 72,
							y: 120,
							width: 640,
							height: 350,
							props: { chart },
						},
					],
				},
			],
		},
	});
	const bytes = await buildOsOutputOfficeExport("pptx", content, "Brief");
	const parts = unzipSync(bytes);
	expectPackageTargetsExist(parts);
	const masterThemes = ["slideMaster", "notesMaster"].map((master) => {
		const rels = new TextDecoder().decode(
			parts[`ppt/${master}s/_rels/${master}1.xml.rels`],
		);
		return rels.match(/Type="[^"]+\/theme" Target="([^"]+)"/)?.[1];
	});
	expect(masterThemes).not.toContain(undefined);
	expect(new Set(masterThemes).size).toBe(2);
	const embedded = await readOfficeFile(
		parts["ppt/embeddings/chart1-0.xlsx"]!,
		"xlsx",
	);
	expect(embedded).toMatchObject({
		sheets: [
			{
				rows: [
					["Category", "Boats"],
					["East", 12],
					["West", 9],
				],
			},
		],
	});
	const slides = await readOfficeFile(bytes, "pptx");
	expect(slides).toMatchObject({
		slides: [{ charts: [chart] }],
		chartWarnings: [],
	});

	const chartPart = "ppt/charts/chart1-0.xml";
	const slideRels = "ppt/slides/_rels/slide1.xml.rels";
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const unsupported = zipSync({
		...parts,
		[chartPart]: encoder.encode(
			decoder
				.decode(parts[chartPart])
				.replaceAll("c:barChart", "c:doughnutChart"),
		),
	});
	expect(await readOfficeFile(unsupported, "pptx")).toMatchObject({
		chartWarnings: [
			"Slide 1: Chart “Boats” was left out: doughnut charts aren’t supported.",
		],
	});
	const external = zipSync({
		...parts,
		[slideRels]: encoder.encode(
			decoder
				.decode(parts[slideRels])
				.replace(
					'Target="../charts/chart1-0.xml"',
					'Target="https://example.invalid/chart.xml" TargetMode="External"',
				),
		),
	});
	expect(await readOfficeFile(external, "pptx")).toMatchObject({
		chartWarnings: [
			"Slide 1: A chart was left out: its chart data is missing or linked outside the file.",
		],
	});
});

describe("xlsx export", () => {
	it("keeps safe Excel cell links with their labels through sorting and export", async () => {
		const source = await createZip([
			xmlPart(
				"xl/workbook.xml",
				'<workbook><sheets><sheet name="Offers" r:id="rId1"/></sheets></workbook>',
			),
			xmlPart(
				"xl/_rels/workbook.xml.rels",
				'<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
			),
			xmlPart(
				"xl/worksheets/sheet1.xml",
				"<worksheet><sheetData>" +
					'<row r="1"><c r="A1" t="inlineStr"><is><t>Zulu</t></is></c><c r="B1" t="inlineStr"><is><t>Jump</t></is></c></row>' +
					'<row r="2"><c r="A2" t="str"><f>HYPERLINK("https://example.com/offer","Offer")</f><v>Old cache</v></c></row>' +
					'<row r="3"><c r="A3" t="inlineStr"><is><t>javascript:alert(1)</t></is></c></row>' +
					'</sheetData><hyperlinks><hyperlink ref="A1" r:id="rId2"/><hyperlink ref="B1" location="Offers!A2"/><hyperlink ref="A3" r:id="rId3"/></hyperlinks></worksheet>',
			),
			xmlPart(
				"xl/worksheets/_rels/sheet1.xml.rels",
				'<Relationships><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/>' +
					'<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/></Relationships>',
			),
		]);
		const copy = editableCopyContent(
			await readOfficeFile(source, "xlsx", { forEditableCopy: true }),
		);
		if (copy.kind !== "sheet" || !copy.workbook)
			throw new Error("Expected workbook");
		const evaluated = evaluateWorkbook(copy.workbook);
		const sheet = evaluated.sheets[0]!;
		expect(
			sheet.rows.map((row) => [row[0]?.value, workbookCellLink(row[0])]),
		).toEqual([
			["Zulu", "https://example.com"],
			["Offer", "https://example.com/offer"],
			["javascript:alert(1)", undefined],
		]);
		const sorted = sortRange(
			evaluated,
			sheet.id,
			{ rowStart: 0, rowEnd: 1, columnStart: 0, columnEnd: 1 },
			0,
			"ascending",
		);
		const inserted = insertRows(sorted, sheet.id, 0);
		expect(inserted.sheets[0]!.rows[2]![0]).toMatchObject({
			value: "Zulu",
			link: "https://example.com",
		});

		const parts = unzipSync(
			await buildOsOutputOfficeExport(
				"xlsx",
				projectWorkbook(inserted),
				"Links",
			),
		);
		const xml = strFromU8(parts["xl/worksheets/sheet1.xml"]!);
		expect(xml).toContain('<hyperlink ref="A3" r:id="rId2"/>');
		expect(xml).toContain(
			'<hyperlink ref="B3" location="&apos;Offers&apos;!A2"/>',
		);
		expect(xml).toContain(
			"HYPERLINK(&quot;https://example.com/offer&quot;,&quot;Offer&quot;)",
		);
		const rels = strFromU8(parts["xl/worksheets/_rels/sheet1.xml.rels"]!);
		expect(rels).toContain(
			'Target="https://example.com" TargetMode="External"',
		);
		expect(rels).not.toContain("javascript:");
	});

	it("keeps Excel dimensions, filters and manual visibility through editable copy and export", async () => {
		const worksheet = (filter: string) =>
			'<worksheet><sheetFormatPr defaultColWidth="18" defaultRowHeight="15"/>' +
			'<cols><col min="1" max="1" width="12"/><col min="2" max="2" width="32" hidden="1"/></cols>' +
			'<sheetData><row r="1"><c r="A1"><f>SUM(A2:A4)</f><v>30</v></c><c r="C1" t="inlineStr"><is><t>Status</t></is></c></row>' +
			'<row r="2" ht="36" customHeight="1"><c r="A2"><v>10</v></c><c r="B2" t="inlineStr"><is><t>Private column</t></is></c><c r="C2" t="inlineStr"><is><t>Open &amp; ready</t></is></c></row>' +
			'<row r="3" hidden="1"><c r="C3" t="inlineStr"><is><t>Closed</t></is></c></row>' +
			'<row r="4" hidden="1"><c r="A4"><v>20</v></c><c r="C4" t="inlineStr"><is><t>Private row</t></is></c></row></sheetData>' +
			`<autoFilter ref="B1:C3"><filterColumn colId="1">${filter}</filterColumn></autoFilter></worksheet>`;
		const source = await createZip([
			xmlPart(
				"xl/workbook.xml",
				'<workbook><sheets><sheet name="Simple" r:id="rId1"/><sheet name="Private sheet" state="veryHidden" r:id="rId2"/></sheets></workbook>',
			),
			xmlPart(
				"xl/_rels/workbook.xml.rels",
				'<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
			),
			xmlPart(
				"xl/worksheets/sheet1.xml",
				worksheet('<filters><filter val="Open &amp; ready"/></filters>'),
			),
			xmlPart(
				"xl/worksheets/sheet2.xml",
				worksheet('<top10 top="1" percent="0" val="10"/>'),
			),
		]);
		const uploaded = await readOfficeFile(source, "xlsx", {
			forEditableCopy: true,
		});
		expect(uploaded).toMatchObject({
			unsupportedFilters: ["Top 10 filters"],
			copyLosses: { filters: 1 },
		});
		const copy = normalizeOsOutputInput(editableCopyContent(uploaded));
		if (copy.kind !== "sheet" || !copy.workbook)
			throw new Error("Expected an editable workbook");
		const [sheet, unsupported] = copy.workbook.sheets;
		expect(sheet!.columns.map((column) => column.width)).toEqual([
			84, 224, 126,
		]);
		expect(sheet!.rowHeights?.[1]).toBe(48);
		expect([...filteredRows(sheet!)]).toEqual([2]);
		expect([...filteredRows(unsupported!)]).toEqual([]);
		expect(sheet).toMatchObject({ hiddenRows: [3], hiddenColumns: [1] });
		expect(unsupported).toMatchObject({
			hidden: "veryHidden",
			hiddenRows: [2, 3],
		});
		const calculated = evaluateWorkbook(copy.workbook);
		expect(calculated.sheets[0]?.rows[0]?.[0]?.value).toBe(30);
		const chart = (id: string, range: string) =>
			OsWorkbookChartSchema.parse({ id, title: id, range, type: "column" });
		calculated.sheets[0]!.charts = [
			chart("Visible total", "A1"),
			chart("Private column chart", "A1:C1"),
			chart("Private row chart", "A1:A4"),
			chart("Closed rows chart", "C2:C3"),
		];
		calculated.sheets[1]!.charts = [chart("Private sheet chart", "A1")];
		const visibleCopy = projectWorkbook(calculated);
		const reader = sharedSheetContent(calculated);
		expect(JSON.stringify(reader)).not.toMatch(/Private|Closed|SUM/);
		expect(reader.workbook.sheets[0]?.charts?.map(({ id }) => id)).toEqual([
			"Visible total",
		]);
		expect(reader.workbook.sheets[0]?.rows[0]?.[0]?.value).toBe(30);
		const linked = structuredClone(calculated);
		const url = "https://example.com/";
		const cell = { value: "Offer", formulaLink: `${url}hidden` };
		linked.sheets[0]!.rows[0]![0] = {
			value: "Offer",
			input: `=HYPERLINK("${url}","Offer")`,
		};
		linked.sheets[0]!.rows[0]![2] = {
			...cell,
			input: `=HYPERLINK("${url}"&B4,"Offer")`,
		};
		const links = sharedSheetContent(linked).workbook.sheets[0]?.rows[0];
		expect(links?.[0]?.link).toBe(url);
		expect(JSON.stringify(links?.[2])).not.toContain("hidden");
		const html = renderOsOutputHtml(
			{ kind: "sheet", title: "Workbook" },
			{ revision: 1, createdAt: "2026-12-30T00:00:00Z", content: visibleCopy },
		);
		expect(html).not.toMatch(/Private|Closed/);
		expect(html).toContain(">30</td>");
		const csv = new TextDecoder().decode(
			(await buildOsSheetCsv(visibleCopy)).bytes,
		);
		expect(csv).toContain("30,Status");
		expect(csv).not.toMatch(/Private|Closed/);
		const shown = projectWorkbook(
			editSheetVisibility(calculated, {
				axis: "row",
				sheetId: sheet!.id,
				hidden: false,
				start: 3,
				end: 3,
			}),
		);
		expect(
			new TextDecoder().decode((await buildOsSheetCsv(shown)).bytes),
		).toContain("20,Private row");

		// The named column makes the export add a header above the imported rows.
		sheet!.columns[0] = {
			...sheet!.columns[0]!,
			gridLabel: false,
			label: "Item",
		};
		const parts = unzipSync(
			await buildOsOutputOfficeExport("xlsx", copy, "Filter"),
		);
		const exported = readPart(parts, "xl/worksheets/sheet1.xml").worksheet;
		expect(exported.cols.col[1]).toMatchObject({ "@hidden": "1" });
		expect(exported.sheetData.row[4]).toMatchObject({
			"@r": "5",
			"@hidden": "1",
		});
		expect(
			readPart(parts, "xl/workbook.xml").workbook.sheets.sheet[1],
		).toMatchObject({ "@state": "veryHidden" });
		expect(
			exported.cols.col.map((col: XmlNode) => Number(col["@width"])),
		).toEqual([12, 32, 18]);
		expect(exported.sheetData.row[2]).toMatchObject({
			"@r": "3",
			"@ht": "36",
			"@customHeight": "1",
		});
		expect(exported.sheetData.row[2]).not.toHaveProperty("@hidden");
		expect(exported.sheetData.row[3]).toMatchObject({
			"@r": "4",
			"@hidden": "1",
		});
		expect(exported.autoFilter).toMatchObject({
			"@ref": "B2:C4",
			filterColumn: {
				"@colId": "1",
				filters: { filter: { "@val": "Open & ready" } },
			},
		});
	});

	it("exports the same filtered subtotals as the workbook, even from an old cache", async () => {
		const workbook = workbookFromProjection({
			kind: "sheet",
			columns: ["Supplier", "Amount", "Visible subtotal"],
			rows: [
				["Supplier", "Amount"],
				["Alder", 12],
				['=IF(B3>20,"Other","Alder")', 25],
				["Alder", 7],
				["Totals", "=SUBTOTAL(9,B2:B4)", "=SUBTOTAL(109,B2:B4)"],
			],
		});
		const sheet = workbook.sheets[0]!;
		sheet.rows[4]![1]!.value = 44;
		sheet.rows[4]![2]!.value = 44;
		sheet.hiddenRows = [3];
		sheet.filter = {
			row: 0,
			endRow: 3,
			columns: [0, 1],
			criteria: { "0": ["s:Alder"] },
			rowOrder: [1, 2, 3],
			sort: null,
		};
		const calculated = evaluateWorkbook(workbook);
		expect(calculated.sheets[0]?.rows[4]?.map((cell) => cell?.value)).toEqual([
			"Totals",
			19,
			12,
		]);
		const content = projectWorkbook(workbook);
		const csv = await buildOsSheetCsv(content);
		expect(new TextDecoder().decode(csv.bytes)).toContain(
			"Alder,12,\r\nTotals,19,12",
		);
		const parts = unzipSync(
			await buildOsOutputOfficeExport("xlsx", content, "Suppliers"),
		);
		const xml = readPart(parts, "xl/worksheets/sheet1.xml").worksheet;
		expect(xml.sheetPr).toMatchObject({ "@filterMode": "1" });
		expect(xml.autoFilter).toMatchObject({
			"@ref": "A2:B5",
			filterColumn: { filters: { filter: { "@val": "Alder" } } },
		});
		expect(
			xml.sheetData.row
				.filter((row: XmlNode) => row["@hidden"] === "1")
				.map((row: XmlNode) => row["@r"]),
		).toEqual(["4", "5"]);
		expect(xml.sheetData.row.at(-1)?.c.slice(1)).toMatchObject([
			{ f: "SUBTOTAL(9,B3:B5)", v: "19" },
			{ f: "SUBTOTAL(109,B3:B5)", v: "12" },
		]);
	});

	it("keeps Excel fonts and cell edges through copy and download, and reports unsupported styles", async () => {
		const source = zipSync({
			"xl/workbook.xml": strToU8(
				'<workbook xmlns:r="r"><sheets><sheet name="Budget" sheetId="1" r:id="s1"/></sheets></workbook>',
			),
			"xl/_rels/workbook.xml.rels": strToU8(
				'<Relationships><Relationship Id="s1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
			),
			"xl/styles.xml": strToU8(
				`<styleSheet><numFmts><numFmt numFmtId="164" formatCode="#,##0.0"/><numFmt numFmtId="165" formatCode="0 &quot;pcs&quot;"/></numFmts>` +
					'<fonts><font><name val="Calibri"/></font><font><name val="Georgia"/></font></fonts>' +
					'<borders><border><left/></border><border diagonalDown="1"><left style="thin"><color rgb="FF204060"/></left><bottom style="double"/><diagonal style="thin"/></border></borders>' +
					'<cellXfs><xf/><xf fontId="1" borderId="1" numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>',
			),
			"xl/worksheets/sheet1.xml": strToU8(
				'<worksheet><sheetData><row r="1"><c r="A1" s="1"><v>1234.5</v></c><c r="B1" s="2"><v>8</v></c><c r="C1" s="1"/></row></sheetData></worksheet>',
			),
			"xl/worksheets/_rels/sheet1.xml.rels": strToU8(
				'<Relationships><Relationship Id="c" Type="x/comments" Target="../comments1.xml"/></Relationships>',
			),
			"xl/comments1.xml": strToU8(
				'<comments><commentList><comment ref="A1"/></commentList></comments>',
			),
		});
		const uploaded = await readOfficeFile(source, "xlsx", {
			forEditableCopy: true,
		});
		expect(uploaded).toMatchObject({
			copyLosses: { comments: 1, cellBorders: 2, numberFormats: 1 },
		});
		const cellStyle = {
			fontFamily: "Georgia",
			borders: {
				left: { style: "thin", color: "#204060" },
				bottom: { style: "double" },
			},
			numberFormat: "number",
			decimals: 1,
		};
		const checkStyles = (
			content: Awaited<ReturnType<typeof readOfficeFile>>,
		) => {
			expect(content).toMatchObject({
				sheets: [
					{
						cellFormats: expect.arrayContaining([
							{ row: 0, column: 0, format: cellStyle },
							{ row: 0, column: 2, format: cellStyle },
						]),
					},
				],
			});
		};
		checkStyles(await readOfficeFile(source, "xlsx"));
		checkStyles(uploaded);
		const exported = await buildOsOutputOfficeExport(
			"xlsx",
			editableCopyContent(uploaded),
			"Budget",
		);
		expect(strFromU8(unzipSync(exported)["xl/styles.xml"]!)).toContain(
			'formatCode="#,##0.0"',
		);
		checkStyles(await readOfficeFile(exported, "xlsx"));
	});

	it("recalculates copied Excel names and keeps saved values for unsupported names", async () => {
		const source = await createZip([
			xmlPart(
				"xl/workbook.xml",
				`<workbook><sheets><sheet name="Data" r:id="data"/><sheet name="Year's Budget" r:id="budget"/></sheets>
				<definedNames>
					<definedName name="Sales">Data!$B$2:$B$4</definedName>
					<definedName name="VAT">1.9E-1</definedName>
					<definedName name="VAT" localSheetId="0">0.25</definedName>
					<definedName name="Budget">'Year''s Budget'!$G$1</definedName>
					<definedName name="Data">99</definedName>
					<definedName name="B">99</definedName>
					<definedName name="SUM">99</definedName>
					<definedName name="External">'[1]Data'!$B$2</definedName>
					<definedName name="Computed">SUM(Data!$B$2:$B$4)</definedName>
					<definedName name="_xlnm.Print_Area" localSheetId="1">'Year''s Budget'!$A$1:$G$2</definedName>
				</definedNames></workbook>`,
			),
			xmlPart(
				"xl/_rels/workbook.xml.rels",
				'<Relationships><Relationship Id="data" Target="worksheets/data.xml"/><Relationship Id="budget" Target="worksheets/budget.xml"/></Relationships>',
			),
			xmlPart(
				"xl/worksheets/data.xml",
				`<worksheet><sheetData><row r="1"><c r="A1"><f>100*VAT</f></c></row>${[
					10, 20, 30,
				]
					.map(
						(value, index) =>
							`<row r="${index + 2}"><c r="B${index + 2}"><v>${value}</v></c></row>`,
					)
					.join("")}</sheetData></worksheet>`,
			),
			xmlPart(
				"xl/worksheets/budget.xml",
				`<worksheet><sheetData>
				<row r="1">
					<c r="A1"><f>SUM(Sales)</f><v>60</v></c>
					<c r="B1"><f>SUM(sales)*VAT</f><v>11.4</v></c>
					<c r="C1"><f>IF("Sales"="Sales",Budget+Data!$B$2+Data!VAT,0)</f></c>
					<c r="D1"><f t="shared" si="0" ref="D1:D2">External+Computed</f><v>7</v></c>
					<c r="E1" t="str"><f>Computed</f><v>=Saved text</v></c>
					<c r="F1"><f>SUM(_xlnm.Print_Area)</f></c>
					<c r="G1"><v>5</v></c>
				</row><row r="2"><c r="D2"><f t="shared" si="0"/><v>8</v></c></row>
				</sheetData></worksheet>`,
			),
		]);
		const uploaded = await readOfficeFile(source, "xlsx", {
			forEditableCopy: true,
		});
		expect(uploaded.copyLosses).toMatchObject({ namedFormulas: 4 });
		const copy = normalizeOsOutputInput(editableCopyContent(uploaded));
		if (copy.kind !== "sheet" || !copy.workbook)
			throw new Error("Expected an editable workbook");
		const workbook = evaluateWorkbook(copy.workbook);
		const [data, budget] = workbook.sheets;
		expect(data!.rows[0]?.[0]?.value).toBe(25);
		expect(budget!.rows[0]!.map((cell) => cell?.value)).toEqual([
			60,
			11.4,
			15.25,
			7,
			"=Saved text",
			null,
			5,
		]);
		expect(budget!.rows[1]?.[3]).toMatchObject({ input: "8", value: 8 });

		data!.rows[1]![1]!.input = "50";
		const recalculated = evaluateWorkbook(workbook);
		expect(recalculated.sheets[1]?.rows[0]?.[0]?.value).toBe(100);
		expect(recalculated.sheets[1]?.rows[0]?.[1]?.value).toBe(19);
		expect(recalculated.sheets[1]?.rows[0]?.[3]?.value).toBe(7);

		const exported = await buildOsOutputOfficeExport(
			"xlsx",
			projectWorkbook(recalculated),
			"Budget",
		);
		const reopened = await readOfficeFile(exported, "xlsx");
		if (reopened.kind !== "sheet") throw new Error("Expected a workbook");
		expect(reopened.sheets[1]?.formulas.map(({ formula }) => formula)).toEqual([
			"SUM(Data!$B$2:$B$4)",
			"SUM(Data!$B$2:$B$4)*0.19",
			`IF("Sales"="Sales",'Year''s Budget'!$G$1+Data!$B$2+0.25,0)`,
		]);
	});

	it("keeps filled-down and newer formulas live, and the saved value of others", async () => {
		const source = await createZip([
			xmlPart(
				"xl/workbook.xml",
				'<workbook><sheets><sheet name="Stock" r:id="rId1"/></sheets></workbook>',
			),
			xmlPart(
				"xl/_rels/workbook.xml.rels",
				'<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
			),
			xmlPart(
				"xl/worksheets/sheet1.xml",
				`<worksheet><sheetData>
				<row r="1"><c r="A1"><v>2</v></c><c r="B1"><f t="shared" si="0" ref="B1:B2">A1*2</f><v>4</v></c><c r="C1" t="str"><f>_xlfn.IFS(A1=2,"_xlfn.two",TRUE,"other")</f><v>_xlfn.two</v></c></row>
				<row r="2"><c r="A2"><v>3</v></c><c r="B2"><f t="shared" si="0"/><v>6</v></c><c r="C2"><f>_xlfn.XLOOKUP(3,A1:A2,B1:B2)</f><v>6</v></c></row>
				<row r="3">
					<c r="B3"><f>IFERROR(__xludf.DUMMYFUNCTION("IMPORTRANGE(""x"",""A1"")"),7)</f><v>7</v></c>
					<c r="C3"><f>C2+B3</f><v>13</v></c>
					<c r="D3"><f t="shared" si="1" ref="D3:E3">SUM(A:A)</f><v>5</v></c>
					<c r="E3"><f t="shared" si="1"/><v>17</v></c>
					<c r="F3"><f>SUM(A2:A)</f><v>3</v></c>
					<c r="G3"><f>SUM(2:2)</f><v>15</v></c>
				</row>
				</sheetData></worksheet>`,
			),
		]);
		const uploaded = keepUncalculatedValues(
			await readOfficeFile(source, "xlsx", { forEditableCopy: true }),
		);
		expect(uploaded).toMatchObject({
			copyLosses: { uncalculated: 2 },
			uncalculatedParts: ["XLOOKUP", "IMPORTRANGE"],
		});
		const copy = normalizeOsOutputInput(editableCopyContent(uploaded));
		if (copy.kind !== "sheet" || !copy.workbook)
			throw new Error("Expected a workbook");
		copy.workbook.sheets[0]!.rows[1]![0]!.input = "10";
		const workbook = evaluateWorkbook(copy.workbook);
		expect(
			workbook.sheets[0]!.rows.map((row) => row.map((cell) => cell?.value)),
		).toEqual([
			[2, 4, "_xlfn.two", null, null, null, null],
			[10, 20, 6, null, null, null, null],
			[null, 7, 13, 12, 31, 10, 36],
		]);
		// Excel shows #NAME? for a newer function without its prefix.
		const exported = unzipSync(
			await buildOsOutputOfficeExport(
				"xlsx",
				projectWorkbook(workbook),
				"Stock",
			),
		);
		expect(strFromU8(exported["xl/worksheets/sheet1.xml"]!)).toContain(
			"<f>_xlfn.IFS(A1=2,",
		);
	});

	it("recalculates imported TEXT year fields and writes fresh string caches", async () => {
		const cases = [
			["d-m-y", "11-10-52", "11-10-y"],
			["dd-mm-yY", "11-10-52", "11-10-52"],
			["DdD-mMm-YyY", "Sat-Oct-1952", "Sat-Oct-52Y"],
			["yYyY", "1952", "1952"],
			['Y"yYY AM/PM "h:mm \\Y', "52yYY AM/PM 14:35 Y", "stale"],
			["hh:mm:ss.000 am/pm", "#VALUE!", "02:35:27.000 PM"],
			["y", "03", "y"],
		];
		const source = await createZip([
			xmlPart(
				"xl/workbook.xml",
				'<workbook><workbookPr date1904="1"/><sheets><sheet name="Tests" r:id="rId1"/></sheets></workbook>',
			),
			xmlPart(
				"xl/_rels/workbook.xml.rels",
				'<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
			),
			xmlPart(
				"xl/styles.xml",
				'<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="22"/></cellXfs></styleSheet>',
			),
			xmlPart(
				"xl/worksheets/sheet1.xml",
				`<worksheet><sheetData>${cases
					.map(([pattern, , cache], index) => {
						const row = index + 2;
						const formula =
							index === 0
								? '<f t="shared" si="0" ref="A2:A8">TEXT(C2,B2)</f>'
								: index === 4
									? `<f>TEXT(C${row},"${pattern!.replaceAll('"', '""')}")</f>`
									: '<f t="shared" si="0"/>';
						const serial =
							index === 6 ? 36191.170208437499 : 17816.607951388887;
						return `<row r="${row}"><c r="A${row}" t="str">${formula}<v>${cache}</v></c><c r="B${row}" t="inlineStr"><is><t>${pattern}</t></is></c><c r="C${row}" s="1"><v>${serial}</v></c></row>`;
					})
					.join("")}</sheetData></worksheet>`,
			),
		]);
		const uploaded = await readOfficeFile(source, "xlsx", {
			forEditableCopy: true,
		});
		expect(uploaded.copyLosses).toMatchObject({ textFormats: 1 });
		const copy = normalizeOsOutputInput(editableCopyContent(uploaded));
		if (copy.kind !== "sheet" || !copy.workbook)
			throw new Error("Expected a workbook");
		const [sheet] = evaluateWorkbook(copy.workbook).sheets;
		expect(sheet!.rows.slice(1).map((row) => row[0]?.value)).toEqual(
			cases.map(([, expected]) => expected),
		);
		const exported = await buildOsOutputOfficeExport("xlsx", copy, "Tests");
		const reopened = await readOfficeFile(exported, "xlsx");
		if (reopened.kind !== "sheet") throw new Error("Expected a workbook");
		expect(reopened.sheets[0]?.rows.slice(1).map((row) => row[0])).toEqual(
			cases.map(([, expected, cache]) =>
				expected === "#VALUE!" ? cache : expected,
			),
		);
		expect(reopened.sheets[0]?.formulas).toContainEqual({
			row: 3,
			column: 0,
			formula: "TEXT(C4,B4)",
		});
	});

	it.each([false, true])(
		"reopens 5,000 copied dates as numbers (source uses 1904 system: %s)",
		async (date1904) => {
			const firstDate = 46024; // 2026-01-02 in the 1900 system.
			const sourceDate = firstDate - (date1904 ? 1462 : 0);
			const dateRows = Array.from({ length: 5000 }, (_, index) => {
				const row = index + 2;
				const otherCells =
					index === 0
						? '<c r="B2" s="1" t="inlineStr"><is><t>2026-01-02</t></is></c>' +
							'<c r="C2" s="2"><v>12.5</v></c><c r="D2" s="3"><v>0.5</v></c>'
						: "";
				return `<row r="${row}"><c r="A${row}" s="1"><v>${sourceDate + index}</v></c>${otherCells}</row>`;
			});
			const source = await createZip([
				xmlPart(
					"xl/workbook.xml",
					`<workbook><workbookPr date1904="${Number(date1904)}"/><sheets><sheet name="Ledger" r:id="rId1"/><sheet name="Summary" r:id="rId2"/></sheets></workbook>`,
				),
				xmlPart(
					"xl/_rels/workbook.xml.rels",
					'<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
				),
				xmlPart(
					"xl/styles.xml",
					'<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="7"/><xf numFmtId="20"/><xf numFmtId="22"/></cellXfs></styleSheet>',
				),
				xmlPart(
					"xl/worksheets/sheet1.xml",
					`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c></row>${dateRows.join("")}</sheetData><mergeCells><mergeCell ref="A1:B1"/></mergeCells></worksheet>`,
				),
				xmlPart(
					"xl/worksheets/sheet2.xml",
					`<worksheet><sheetData><row r="1"><c r="A1" s="2"><f>Ledger!C2*2</f></c><c r="B1" s="4"><f>Ledger!A2+Ledger!D2</f><v>${sourceDate + 0.5}</v></c><c r="C1"><f>Ledger!A5001-Ledger!A2</f></c></row></sheetData></worksheet>`,
				),
			]);
			const upload = await readOfficeFile(source, "xlsx", {
				forEditableCopy: true,
			});
			expect(upload.copyLosses).toEqual({
				charts: 0,
				comments: 0,
				pictures: 0,
				mergedRanges: 1,
			});
			const copy = normalizeOsOutputInput(editableCopyContent(upload));
			if (copy.kind !== "sheet" || !copy.workbook)
				throw new Error("Expected an editable workbook");
			expect(copy.workbook.sheets[1]?.rows[0]?.[1]?.value).toBe(
				firstDate + 0.5,
			);
			const workbook = evaluateWorkbook(copy.workbook);
			const exported = await buildOsOutputOfficeExport(
				"xlsx",
				projectWorkbook(workbook),
				"Ledger",
			);
			const reopened = await readOfficeFile(exported, "xlsx");
			if (reopened.kind !== "sheet") throw new Error("Expected a workbook");
			const [ledger, summary] = reopened.sheets;
			expect(ledger!.rows.slice(1).map((row) => row[0])).toEqual(
				Array.from({ length: 5000 }, (_, index) => firstDate + index),
			);
			expect(
				ledger!.cellFormats
					?.filter(
						({ column, format }) =>
							column === 0 && format.numberFormat !== undefined,
					)
					.map(({ row, format }) => [row, format.numberFormat]),
			).toEqual(
				Array.from({ length: 5000 }, (_, index) => [index + 1, "date"]),
			);
			expect(ledger!.rows[1]).toEqual([firstDate, "2026-01-02", 12.5, 0.5]);
			expect(ledger!.cellFormats).toContainEqual({
				row: 1,
				column: 2,
				format: {
					fontFamily: "Calibri",
					numberFormat: "currency",
					currency: "USD",
					decimals: 2,
				},
			});
			expect(summary).toMatchObject({
				rows: [[25, firstDate + 0.5, 4999]],
				formulas: [
					{ row: 0, column: 0, formula: "Ledger!C2*2" },
					{ row: 0, column: 1, formula: "Ledger!A2+Ledger!D2" },
					{ row: 0, column: 2, formula: "Ledger!A5001-Ledger!A2" },
				],
				cellFormats: [
					{
						row: 0,
						column: 0,
						format: {
							fontFamily: "Calibri",
							numberFormat: "currency",
							currency: "USD",
							decimals: 2,
						},
					},
					{ row: 0, column: 1, format: { numberFormat: "datetime" } },
					{ row: 0, column: 2, format: { fontFamily: "Calibri" } },
				],
			});
		},
	);

	it("exports conditional totals and pivot totals for 500 expense rows", async () => {
		const categories = ["Travel", "Meals", "Supplies", "Lodging", "Events"];
		const formulas = categories.map((category, index) => {
			const row = 502 + index;
			return [
				category,
				`=SUMIF($C$2:$C$501,$A${row},$E$2:$E$501)`,
				`=SUMIFS(E2:E501,C2:C501,A${row})`,
			];
		});
		const workbook = workbookFromProjection({
			kind: "sheet",
			columns: ["A", "B", "Category", "D", "Amount"],
			rows: [
				[],
				...Array.from({ length: 500 }, (_, index) => [
					null,
					null,
					categories[index % categories.length]!,
					null,
					(index + 1) / 4,
				]),
				...formulas,
			],
		});
		const expenses = workbook.sheets[0]!;
		for (const column of expenses.columns) column.gridLabel = true;
		workbook.sheets.push({
			id: "pivot",
			name: "Pivot",
			columns: expenses.columns,
			rows: [],
			pivot: OsWorkbookPivotSchema.parse({
				sourceSheetId: expenses.id,
				sourceRange: "C2:E501",
				rowField: "Category",
				valueField: "Amount",
			}),
		});

		const content = projectWorkbook(evaluateWorkbook(workbook));
		const parts = unzipSync(
			await buildOsOutputOfficeExport("xlsx", content, "Expenses"),
		);
		const expenseRows = readPart(parts, "xl/worksheets/sheet1.xml").worksheet
			.sheetData.row;
		const pivotRows = readPart(parts, "xl/worksheets/sheet2.xml").worksheet
			.sheetData.row;
		const pivotTotals = new Map(
			pivotRows.slice(1).map(({ c }: XmlNode) => [c[0].is.t["#text"], c[1].v]),
		);
		const totals = [6212.5, 6237.5, 6262.5, 6287.5, 6312.5];
		for (const [index, [category, sumif, sumifs]] of formulas.entries()) {
			const value = String(totals[index]);
			expect(pivotTotals.get(category)).toBe(value);
			const { c: cells } = expenseRows.find(
				(row: XmlNode) => row["@r"] === String(502 + index),
			);
			expect(cells.slice(1, 3)).toMatchObject([
				{ f: sumif!.slice(1), v: value },
				{ f: sumifs!.slice(1), v: value },
			]);
		}
	});

	const workbook: OsOutputContent = {
		kind: "sheet",
		columns: [],
		rows: [],
		workbook: {
			activeSheetId: "pipeline",
			sheets: [
				{
					id: "pipeline",
					name: "Pipeline",
					columns: [
						{ id: "deal", label: "Deal", width: 210 },
						{ id: "amount", label: "Amount", width: 120 },
					],
					rows: [
						[
							{
								input: "Acme",
								value: "Acme",
								format: { fillColor: "#f00", textColor: "Navy" },
							},
							{ input: "1200", value: 1200 },
						],
						[
							{ input: "Globex", value: "Globex" },
							{ input: "800", value: 800 },
						],
						[null, { input: "=SUM(B1:B2)", value: 2000 }],
					],
					frozenColumns: 1,
				},
				{
					id: "notes",
					name: "Notes",
					columns: [{ id: "note", label: "Note", width: 300 }],
					rows: [
						[
							{ input: "Renewal risk", value: "Renewal risk" },
							{
								input: '=IF(Pipeline!$B$1>1000,"A1 big",LOG10(Pipeline!B1:B2))',
								value: "A1 big",
							},
						],
					],
				},
			],
		},
	};

	it("exports sheets with typed cells, styles, and header-adjusted formulas", async () => {
		const parts = unzipSync(
			await buildOsOutputOfficeExport("xlsx", workbook, "Pipeline"),
		);
		expectPackageTargetsExist(parts);
		const { sheet: tabs } = readPart(parts, "xl/workbook.xml").workbook.sheets;
		expect(tabs.map((tab: XmlNode) => tab["@name"])).toEqual([
			"Pipeline",
			"Notes",
		]);

		const pipeline = readPart(parts, "xl/worksheets/sheet1.xml").worksheet;
		const [header, firstDeal, , total] = pipeline.sheetData.row;
		expect(header.c.map((cell: XmlNode) => cell.is.t["#text"])).toEqual([
			"Deal",
			"Amount",
		]);
		const [deal, amount] = firstDeal.c;
		expect(deal).toMatchObject({
			"@t": "inlineStr",
			is: { t: { "#text": "Acme" } },
		});
		expect(amount["@t"]).toBeUndefined();
		expect(amount.v).toBe("1200");
		expect(total.c[0]).toMatchObject({
			"@r": "B4",
			f: "SUM(B2:B3)",
			v: "2000",
		});

		const styles = readPart(parts, "xl/styles.xml").styleSheet;
		const style = styles.cellXfs.xf[Number(deal["@s"])];
		expect(
			styles.fills.fill[Number(style["@fillId"])].patternFill,
		).toMatchObject({
			"@patternType": "solid",
			fgColor: { "@rgb": "FFFF0000" },
		});
		expect(styles.fonts.font[Number(style["@fontId"])].color["@rgb"]).toBe(
			"FF000080",
		);

		expect(pipeline.sheetViews.sheetView.pane).toMatchObject({
			"@xSplit": "1",
			"@ySplit": "1",
			"@state": "frozen",
		});
		expect(Number(pipeline.cols.col[0]["@width"])).toBeGreaterThan(
			Number(pipeline.cols.col[1]["@width"]),
		);

		const notes = readPart(parts, "xl/worksheets/sheet2.xml").worksheet;
		// The data extends beyond the last labelled column.
		expect(notes.dimension["@ref"]).toBe("A1:B2");
		// Cross-sheet and absolute references shift too; string literals and
		// function names such as LOG10 do not.
		expect(notes.sheetData.row[1].c[1]).toMatchObject({
			"@t": "str",
			f: 'IF(Pipeline!$B$2>1000,"A1 big",LOG10(Pipeline!B2:B3))',
			v: "A1 big",
		});
	});

	it("reads uncached formula cells at the sheet edges along with currency and frozen panes", async () => {
		const columns = ["A", "B"].map((label) => ({
			id: label,
			label,
			width: 120,
			gridLabel: true,
		}));
		const content = projectWorkbook({
			activeSheetId: "inventory",
			currency: "EUR",
			sheets: [
				{
					id: "inventory",
					name: "Inventory",
					columns,
					rows: [
						[
							{ input: "Count", value: "Count" },
							{
								input: "0.125",
								value: 0.125,
								format: {
									numberFormat: "percent",
									decimals: 1,
									bold: true,
									italic: true,
									underline: true,
									strike: true,
									horizontalAlign: "center",
									wrap: true,
								},
							},
						],
						[
							{ input: "42", value: 42 },
							{
								input: "=A2*5",
								value: null,
								format: {
									numberFormat: "currency",
									currency: "USD",
									decimals: 2,
								},
							},
						],
					],
					frozenRows: 1,
					frozenColumns: 0,
				},
				{
					id: "summary",
					name: "Summary",
					columns,
					rows: [[null, { input: "=SUM(Inventory!B2:B2)", value: null }]],
					frozenRows: 0,
					frozenColumns: 0,
				},
			],
		});
		const upload = await buildOsOutputOfficeExport(
			"xlsx",
			content,
			"Inventory",
		);
		const read = await readOfficeFile(upload, "xlsx");
		expect(read).toMatchObject({
			kind: "sheet",
			sheets: [
				{
					name: "Inventory",
					rows: [
						["Count", 0.125],
						[42, null],
					],
					formulas: [{ row: 1, column: 1, formula: "A2*5" }],
					frozenRows: 1,
					frozenColumns: 0,
					cellFormats: [
						{ row: 0, column: 0, format: { fontFamily: "Calibri" } },
						{
							row: 0,
							column: 1,
							format: {
								numberFormat: "percent",
								decimals: 1,
								bold: true,
								italic: true,
								underline: true,
								strike: true,
								horizontalAlign: "center",
								wrap: true,
							},
						},
						{ row: 1, column: 0, format: { fontFamily: "Calibri" } },
						{
							row: 1,
							column: 1,
							format: {
								numberFormat: "currency",
								currency: "USD",
								decimals: 2,
							},
						},
					],
				},
				{
					name: "Summary",
					rows: [[null, null]],
					formulas: [{ row: 0, column: 1, formula: "SUM(Inventory!B2:B2)" }],
				},
			],
		});
	});

	it("keeps grid-only sheets at A1 and exports only authored column titles", async () => {
		const grid = {
			id: "grid",
			name: "Grid",
			columns: [
				{ id: "column-1", label: "A", width: 120 },
				{
					id: "column-c43c7b96-978e-4c3a-a58f-2e39816722db",
					label: "B",
					width: 120,
				},
				{ id: "column-3", label: "C", width: 120, gridLabel: true },
			],
			rows: [
				[
					{ input: "Item", value: "Item" },
					{ input: "Units", value: "Units" },
				],
				[
					{ input: "Orchid", value: "Orchid" },
					{ input: "42", value: 42 },
					{
						input: "=B2*2",
						value: 84,
					},
				],
			],
			frozenRows: 1,
		};
		const content: OsOutputContent = {
			kind: "sheet",
			columns: [],
			rows: [],
			workbook: {
				activeSheetId: grid.id,
				sheets: [
					grid,
					{
						...grid,
						id: "named",
						name: "Named",
						columns: grid.columns.map((column, index) =>
							index === 1 ? { ...column, gridLabel: false } : column,
						),
						rows: [[null, { input: "=Grid!C2", value: 84 }]],
					},
				],
			},
		};
		const parts = unzipSync(
			await buildOsOutputOfficeExport("xlsx", content, "Orchids"),
		);
		const exported = readPart(parts, "xl/worksheets/sheet1.xml").worksheet;
		expect(
			exported.sheetData.row[0].c.map((cell: XmlNode) => [
				cell["@r"],
				cell.is.t["#text"],
			]),
		).toEqual([
			["A1", "Item"],
			["B1", "Units"],
		]);
		expect(exported.sheetData.row[1].c[2]).toMatchObject({
			"@r": "C2",
			f: "B2*2",
			v: "84",
		});
		expect(exported.sheetViews.sheetView.pane["@topLeftCell"]).toBe("A2");

		const named = readPart(parts, "xl/worksheets/sheet2.xml").worksheet;
		expect(named.sheetData.row[0].c).toEqual([
			expect.objectContaining({
				"@r": "B1",
				is: { t: { "#text": "B", "@xml:space": "preserve" } },
			}),
		]);
		expect(named.sheetData.row[1].c[0]).toMatchObject({
			"@r": "B2",
			f: "Grid!C2",
		});

		const html = renderOsOutputHtml(
			{ kind: "sheet", title: "Orchids" },
			{ revision: 1, createdAt: "2026-08-13T00:00:00.000Z", content },
		);
		expect(html).toContain(
			"<h2>Grid</h2><table><tbody><tr><td>Item</td><td>Units</td>",
		);
		expect(html).toContain(
			"<thead><tr><th></th><th>B</th><th></th></tr></thead>",
		);
	});

	it("round-trips XML-sensitive text in a legacy flat sheet", async () => {
		const note = 'Ship "<Tedix> & co"';
		const parts = unzipSync(
			await buildOsOutputOfficeExport(
				"xlsx",
				{ kind: "sheet", columns: ["Note"], rows: [[note]] },
				"Notes",
			),
		);
		const [, data] = readPart(parts, "xl/worksheets/sheet1.xml").worksheet
			.sheetData.row;
		expect(data.c[0].is.t["#text"]).toBe(note);
	});

	it("round-trips Excel colors and rectangular merges through an editable copy", async () => {
		const part = "xl/worksheets/sheet1.xml";
		const source = await createZip([
			xmlPart(
				"xl/workbook.xml",
				'<workbook><sheets><sheet name="Ledger" r:id="rId1"/></sheets></workbook>',
			),
			xmlPart(
				"xl/_rels/workbook.xml.rels",
				'<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
			),
			xmlPart(
				"xl/theme/theme1.xml",
				'<a:theme><a:themeElements><a:clrScheme><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:accent1><a:srgbClr val="336699"/></a:accent1></a:clrScheme></a:themeElements></a:theme>',
			),
			xmlPart(
				"xl/styles.xml",
				"<styleSheet>" +
					'<fonts><font><sz val="12"/><color theme="1"/></font><font><sz val="18"/><color rgb="FFAA1122"/></font><font><sz val="12"/><color auto="1"/></font></fonts>' +
					'<fills><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor theme="4" tint="0.5"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor indexed="0"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor indexed="10"/></patternFill></fill></fills>' +
					'<cellXfs><xf/><xf fontId="0" fillId="1"/><xf fontId="1" fillId="1"/><xf fontId="2" fillId="2"/><xf fillId="3"/></cellXfs>' +
					'<colors><indexedColors><rgbColor rgb="0000AA33"/></indexedColors></colors></styleSheet>',
			),
			xmlPart(
				part,
				'<worksheet><sheetData><row r="1">' +
					'<c r="A1" s="1" t="inlineStr"><is><t>Quarter</t></is></c>' +
					'<c r="B1" s="2" t="inlineStr"><is><t>Ledger</t></is></c><c r="C1" s="1"/>' +
					'<c r="D1" s="3"/><c r="E1" s="4"/></row></sheetData>' +
					'<mergeCells count="2"><mergeCell ref="A1:A3"/><mergeCell ref="B1:C2"/></mergeCells></worksheet>',
			),
		]);
		const formats = [
			{ fillColor: "#8cb3d9" },
			{ fillColor: "#8cb3d9", textColor: "#aa1122", fontSize: 24 },
			{ fillColor: "#8cb3d9" },
			{ fillColor: "#00aa33" },
			{ fillColor: "#ff0000" },
		];
		const preview = await readOfficeFile(source, "xlsx");
		expect(preview).toMatchObject({
			sheets: [
				{
					rows: [["Quarter", "Ledger", null, null, null]],
					cellFormats: formats.map((format, column) => ({
						row: 0,
						column,
						format,
					})),
				},
			],
		});
		const uploaded = await readOfficeFile(source, "xlsx", {
			forEditableCopy: true,
		});
		const copy = normalizeOsOutputInput(editableCopyContent(uploaded));
		if (copy.kind !== "sheet" || !copy.workbook)
			throw new Error("Expected an editable workbook");
		const workbook = copy.workbook;
		const sheet = workbook.sheets[0]!;
		expect(sheet.rows[0]?.map((cell) => cell?.format)).toEqual(formats);
		expect(sheet.rows[0]?.[3]?.value).toBeNull();
		expect(sheet.rows).toHaveLength(3);
		const exported = await buildOsOutputOfficeExport("xlsx", copy, "Ledger");
		const parts = unzipSync(exported);
		const { mergeCells, sheetData } = readPart(parts, part).worksheet;
		expect(mergeCells).toEqual({
			"@count": "2",
			mergeCell: [{ "@ref": "A1:A3" }, { "@ref": "B1:C2" }],
		});
		const { cellXfs, fills, fonts } = readPart(
			parts,
			"xl/styles.xml",
		).styleSheet;
		const cells = sheetData.row.c;
		const styles = cells.map((cell: XmlNode) => cellXfs.xf[Number(cell["@s"])]);
		expect(
			styles.map(
				(style: XmlNode) =>
					fills.fill[Number(style["@fillId"])].patternFill.fgColor["@rgb"],
			),
		).toEqual(["FF8CB3D9", "FF8CB3D9", "FF8CB3D9", "FF00AA33", "FFFF0000"]);
		expect(fonts.font[Number(styles[1]["@fontId"])]).toMatchObject({
			color: { "@rgb": "FFAA1122" },
			sz: { "@val": "18" },
		});
		expect(cells[3]).toMatchObject({ "@r": "D1" });
		expect(cells[3]).not.toHaveProperty("v");

		const blocked = structuredClone(workbook);
		blocked.sheets[0]!.rows[1]![2] = { input: "=1+1", value: null };
		const exportsWithEdits = await Promise.all(
			[
				blocked,
				insertRows(workbook, sheet.id, 2),
				deleteRows(workbook, sheet.id, 2),
				insertRows(workbook, sheet.id, 0),
			].map(
				async (edited) =>
					readPart(
						unzipSync(
							await buildOsOutputOfficeExport(
								"xlsx",
								projectWorkbook(edited),
								"Ledger",
							),
						),
						part,
					).worksheet.mergeCells?.mergeCell,
			),
		);
		expect(exportsWithEdits).toEqual([
			{ "@ref": "A1:A3" },
			{ "@ref": "B1:C2" },
			{ "@ref": "B1:C2" },
			[{ "@ref": "A2:A4" }, { "@ref": "B2:C3" }],
		]);
	});

	it("round-trips a horizontal Excel merge without hiding neighboring values or formulas", async () => {
		const summary = normalizeOsOutputInput({
			kind: "sheet",
			columns: [],
			rows: [],
			workbook: {
				activeSheetId: "summary",
				sheets: [
					{
						id: "summary",
						name: "Summary",
						columns: ["A", "B", "C", "D"].map((label) => ({
							id: label,
							label,
							gridLabel: true,
						})),
						rows: [
							[
								{
									input: "Quarterly review",
									value: "Quarterly review",
									exportColumnSpan: 3,
								},
								null,
								null,
								{ input: "Notes", value: "Notes" },
							],
							[
								{ input: "Status", value: "Status", exportColumnSpan: 3 },
								{ input: "FALSE", value: false },
							],
							[
								{ input: "Totals", value: "Totals", exportColumnSpan: 3 },
								null,
								{ input: "=1+1", value: null },
							],
						],
					},
				],
			},
		});
		const excel = await buildOsOutputOfficeExport("xlsx", summary, "Ledger");
		const parts = unzipSync(excel);
		const { mergeCells } = readPart(
			parts,
			"xl/worksheets/sheet1.xml",
		).worksheet;
		expect(mergeCells).toEqual({
			"@count": "1",
			mergeCell: { "@ref": "A1:C1" },
		});
		expect(await readOfficeFile(excel, "xlsx")).toMatchObject({
			sheets: [
				{
					name: "Summary",
					columnSpans: [{ row: 0, column: 0, span: 3 }],
					rows: [
						["Quarterly review", null, null, "Notes"],
						["Status", false],
						["Totals", null, null],
					],
					formulas: [{ row: 2, column: 2, formula: "1+1" }],
				},
			],
		});
	});
});

describe("document rich formatting and images", () => {
	it("leaves hidden Word text out and reads a text box once", async () => {
		const run = (text: string, properties = "") =>
			`<w:r><w:rPr>${properties}</w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
		const box = `<w:txbxContent><w:p>${run("Call us") + run("Secret box", "<w:vanish/>")}</w:p></w:txbxContent>`;
		const word = await createZip([
			xmlPart(
				"word/document.xml",
				`<w:document xmlns:w="${WORD_NS}"><w:body>
				<w:p>${run("Price ") + run("Secret margin", "<w:vanish/>") + run("100", '<w:vanish w:val="0"/><w:b/>')}<w:r><mc:AlternateContent><mc:Choice><w:drawing><wp:anchor>${box}</wp:anchor></w:drawing></mc:Choice><mc:Fallback><w:pict>${box}</w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>
				<w:p><w:pPr><w:pStyle w:val="NoteChild"/></w:pPr>${run("Secret note") + run("Shown note", '<w:vanish w:val="false"/>')}</w:p>
				<w:p>${run("Secret word", '<w:rStyle w:val="Quiet"/>')}</w:p>
				<w:tbl><w:tr><w:tc><w:p>${run("Row")}</w:p></w:tc></w:tr><w:tr><w:trPr><w:hidden/></w:trPr><w:tc><w:p>${run("Secret row")}</w:p></w:tc></w:tr></w:tbl>
			</w:body></w:document>`,
			),
			xmlPart(
				"word/styles.xml",
				`<w:styles xmlns:w="${WORD_NS}">
				<w:style w:type="paragraph" w:styleId="Note"><w:rPr><w:vanish/></w:rPr></w:style>
				<w:style w:type="paragraph" w:styleId="NoteChild"><w:basedOn w:val="Note"/></w:style>
				<w:style w:type="character" w:styleId="Quiet"><w:rPr><w:vanish/></w:rPr></w:style>
			</w:styles>`,
			),
		]);
		for (const forEditableCopy of [false, true]) {
			const read = await readOfficeFile(word, "docx", { forEditableCopy });
			if (read.kind !== "document") throw new Error("Expected a document");
			expect(JSON.stringify(read)).not.toContain("Secret");
			expect(
				read.blocks.map((block) =>
					block.type === "table" ? block.rows : block.text,
				),
			).toEqual(["Price 100", "Call us", "Shown note", [["Row"]]]);
			if (forEditableCopy)
				expect(read.copyLosses).toMatchObject({ hidden: 4, textBoxes: 1 });
		}
	});

	it("copies Word review ranges and replies back once, including across paragraphs and inside tables", async () => {
		const content = normalizeOsOutputInput({
			kind: "document",
			includeTitleInWordExport: false,
			blocks: [],
			richText: {
				type: "doc",
				content: [
					{
						type: "paragraph",
						content: [{ type: "text", text: "Check berth" }],
					},
					{
						type: "paragraph",
						content: [
							{ type: "text", text: "Check " },
							{ type: "text", text: "berth", marks: [{ type: "bold" }] },
						],
					},
					{
						type: "paragraph",
						content: [{ type: "text", text: "and report." }],
					},
					{
						type: "table",
						content: [
							{
								type: "tableRow",
								content: [
									{
										type: "tableCell",
										content: [
											{
												type: "paragraph",
												content: [{ type: "text", text: "Dock two" }],
											},
										],
									},
								],
							},
						],
					},
				],
			},
		});
		if (content.kind !== "document") throw new Error("Expected document");
		const text = passageTextOf(content.richText);
		const createdAt = "2026-03-01T10:00:00.000Z";
		const thread = (
			id: string,
			start: number,
			quote: string,
		): OsOutputCommentThread => ({
			id,
			anchor: {
				kind: "text",
				passage: passageAt(text, start, start + quote.length),
			},
			present: true,
			revision: 1,
			resolvedAt: null,
			resolvedByType: null,
			resolvedById: null,
			comments: [
				{
					id,
					authorId: "a",
					authorName: "Ada & Co",
					authorType: "user",
					body: id,
					createdAt,
				},
			],
		});
		const crossing = thread(
			"Confirm the berth",
			text.lastIndexOf("berth"),
			"berth\nand",
		);
		crossing.comments.push({
			id: "reply",
			authorId: "b",
			authorName: "Ben",
			authorType: "tedi",
			body: "Confirmed <today>",
			createdAt,
		});
		const table = thread("Use this dock", text.indexOf("two"), "two");
		const resolved = {
			...thread("Resolved note", 0, "Check"),
			resolvedAt: createdAt,
		};
		const deleted = { ...thread("Deleted note", 0, "Check"), present: false };
		const { bytes, commentCounts } = await buildDocx(content, "Berths", [
			crossing,
			table,
			resolved,
			deleted,
		]);
		expect(commentCounts).toEqual({ included: 2, skipped: 1 });
		const parts = unzipSync(bytes);
		expect(strFromU8(parts["word/document.xml"]!)).toContain(
			'<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>',
		);
		expect(strFromU8(parts["word/comments.xml"]!)).not.toMatch(
			/Resolved note|Deleted note/,
		);
		expect(strFromU8(parts["word/commentsExtended.xml"]!)).toContain(
			'w15:paraIdParent="00000001"',
		);
		const copied: NonNullable<Parameters<typeof editableCopyContent>[1]> = [];
		editableCopyContent(
			await readOfficeFile(bytes, "docx", { forEditableCopy: true }),
			copied,
		);
		expect(copied).toEqual([
			{
				authorName: "Ada & Co",
				body: "Confirm the berth",
				createdAt,
				start: text.lastIndexOf("berth"),
				text: "berth\nand",
				replies: [{ authorName: "Ben", body: "Confirmed <today>", createdAt }],
			},
			{
				authorName: "Ada & Co",
				body: "Use this dock",
				createdAt,
				start: text.indexOf("two"),
				text: "two",
			},
		]);
	});

	it("keeps Word List Number styles editable and preserves numbering across Word export", async () => {
		const paragraph = (text: string, properties = "", bold = false) =>
			`<w:p><w:pPr>${properties}</w:pPr><w:r>${bold ? "<w:rPr><w:b/></w:rPr>" : ""}<w:t>${text}</w:t></w:r></w:p>`;
		const numId = (id: number) => `<w:numPr><w:numId w:val="${id}"/></w:numPr>`;
		const style = '<w:pStyle w:val="ListNumber"/>';
		const word = await createZip([
			xmlPart(
				"word/document.xml",
				`<w:document xmlns:w="${WORD_NS}"><w:body>${
					paragraph("Checklist", '<w:pStyle w:val="Heading1"/>') +
					paragraph("Check tide", style, true) +
					'<w:p><w:pPr><w:pStyle w:val="HarborStep"/></w:pPr><w:commentRangeStart w:id="1"/><w:r><w:t>Call pilot</w:t></w:r><w:commentRangeEnd w:id="1"/></w:p>' +
					paragraph("Wait for clearance", style + numId(0)) +
					paragraph("Depart", style) +
					paragraph("Dock", style + numId(8)) +
					paragraph("Secure lines", numId(8)) +
					paragraph("Check knots", '<w:pStyle w:val="HarborDetail"/>')
				}</w:body></w:document>`,
			),
			xmlPart(
				"word/styles.xml",
				`<w:styles xmlns:w="${WORD_NS}">
				<w:style w:type="paragraph" w:styleId="ListNumber"><w:name w:val="List Number"/><w:pPr>${numId(7)}</w:pPr></w:style>
				<w:style w:type="paragraph" w:styleId="HarborStep"><w:basedOn w:val="ListNumber"/></w:style>
				<w:style w:type="paragraph" w:styleId="ListDetail"><w:pPr>${numId(8)}</w:pPr></w:style>
				<w:style w:type="paragraph" w:styleId="HarborDetail"><w:basedOn w:val="ListDetail"/></w:style>
			</w:styles>`,
			),
			xmlPart(
				"word/numbering.xml",
				`<w:numbering xmlns:w="${WORD_NS}">
				<w:abstractNum w:abstractNumId="4">
					<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:pStyle w:val="ListNumber"/><w:lvlText w:val="%1."/></w:lvl>
					<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:pStyle w:val="ListDetail"/><w:lvlText w:val="%1.%2)"/></w:lvl>
				</w:abstractNum>
				<w:num w:numId="7"><w:abstractNumId w:val="4"/></w:num>
				<w:num w:numId="8"><w:abstractNumId w:val="4"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/></w:lvlOverride></w:num>
			</w:numbering>`,
			),
			xmlPart(
				"word/_rels/document.xml.rels",
				'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>',
			),
			xmlPart(
				"word/comments.xml",
				`<w:comments xmlns:w="${WORD_NS}"><w:comment w:id="1" w:author="Reviewer"><w:p><w:r><w:t>Confirm channel.</w:t></w:r></w:p></w:comment></w:comments>`,
			),
		]);
		const input = await readOfficeFile(word, "docx", { forEditableCopy: true });
		expect(input.copyLosses).toMatchObject({ listItems: 0, comments: 1 });
		const comments: NonNullable<Parameters<typeof editableCopyContent>[1]> = [];
		const copy = normalizeOsOutputInput(editableCopyContent(input, comments));
		expect(comments).toEqual([
			{
				authorName: "Reviewer",
				body: "Confirm channel.",
				start: 21,
				text: "Call pilot",
			},
		]);
		if (copy.kind !== "document") throw new Error("Expected a document copy");
		expect(copy.richText?.content).toMatchObject([
			{ type: "heading" },
			{
				type: "orderedList",
				attrs: { start: 1 },
				content: [
					{
						type: "listItem",
						content: [
							{ content: [{ text: "Check tide", marks: [{ type: "bold" }] }] },
						],
					},
					{
						type: "listItem",
						content: [{ content: [{ text: "Call pilot" }] }],
					},
				],
			},
			{ type: "paragraph", content: [{ text: "Wait for clearance" }] },
			{ type: "orderedList", attrs: { start: 3 } },
			{
				type: "orderedList",
				attrs: { start: 5 },
				content: [
					{ type: "listItem", content: [{ type: "paragraph" }] },
					{
						type: "listItem",
						content: [
							{ type: "paragraph" },
							{
								type: "orderedList",
								content: [
									{ content: [{ content: [{ text: "Check knots" }] }] },
								],
							},
						],
					},
				],
			},
		]);

		const exported = await buildOsOutputOfficeExport("docx", copy, "Harbor");
		const parts = unzipSync(exported);
		const paragraphs = readPart(parts, "word/document.xml")["w:document"][
			"w:body"
		]["w:p"];
		const ids = paragraphs.map(
			(p: XmlNode) => p["w:pPr"]?.["w:numPr"]?.["w:numId"]["@w:val"],
		);
		expect(ids).toEqual([
			undefined,
			ids[1],
			ids[1],
			undefined,
			ids[4],
			ids[5],
			ids[5],
			ids[7],
		]);
		expect(ids[7]).not.toBe(ids[6]);
		expect(paragraphs[7]["w:pPr"]["w:numPr"]["w:ilvl"]["@w:val"]).toBe("1");
		const instances = readPart(parts, "word/numbering.xml")["w:numbering"][
			"w:num"
		];
		expect(
			[ids[1], ids[4], ids[5]].map(
				(id) =>
					instances.find((num: XmlNode) => num["@w:numId"] === id)?.[
						"w:lvlOverride"
					]["w:startOverride"]["@w:val"],
			),
		).toEqual(["1", "3", "5"]);
		const reopened = await readOfficeFile(exported, "docx");
		expect(
			reopened.kind === "document" &&
				reopened.blocks.map((block) =>
					block.type === "table" ? block.rows : block.text,
				),
		).toEqual([
			"Checklist",
			"1. Check tide",
			"2. Call pilot",
			"Wait for clearance",
			"3. Depart",
			"5. Dock",
			"6. Secure lines",
			"a. Check knots",
		]);
	});

	it.each([
		{ name: "Bullet", format: "bullet", type: "bulletList" },
		{ name: "Number", format: "decimal", type: "orderedList" },
	])(
		"nests Word List $name styles with separate level-zero numbering",
		async ({ name, format, type }) => {
			const text = (value: string) => `<w:r><w:t>${value}</w:t></w:r>`;
			const paragraph = (style: string, runs: string) =>
				`<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr>${runs}</w:p>`;
			const style = (id: string, display: string, number: number) =>
				`<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${display}"/><w:pPr><w:numPr><w:numId w:val="${number}"/></w:numPr></w:pPr></w:style>`;
			const word = zipSync({
				"word/document.xml": strToU8(
					`<w:document><w:body>${paragraph("top", text("Parent"))}${paragraph(
						"custom",
						`<w:commentRangeStart w:id="1"/>${text("Child")}<w:commentRangeEnd w:id="1"/><w:ins w:id="2" w:author="Reviewer"><w:r><w:t xml:space="preserve"> today</w:t></w:r></w:ins>`,
					)}${paragraph("top", text("Sibling"))}</w:body></w:document>`,
				),
				"word/styles.xml": strToU8(
					`<w:styles>${style("top", `List ${name}`, 1)}${style("sub", `List ${name} 2`, 2)}<w:style w:type="paragraph" w:styleId="custom"><w:name w:val="Harbor details"/><w:basedOn w:val="sub"/></w:style></w:styles>`,
				),
				"word/numbering.xml": strToU8(
					`<w:numbering>${[1, 2]
						.map(
							(id) =>
								`<w:abstractNum w:abstractNumId="${id}"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${format === "bullet" ? "•" : "%1."}"/></w:lvl></w:abstractNum><w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`,
						)
						.join("")}</w:numbering>`,
				),
				"word/_rels/document.xml.rels": strToU8(
					'<Relationships><Relationship Id="comments" Type="word/comments" Target="comments.xml"/></Relationships>',
				),
				"word/comments.xml": strToU8(
					`<w:comments><w:comment w:id="1" w:author="Reviewer"><w:p>${text("Check the detail.")}</w:p></w:comment></w:comments>`,
				),
			});
			const input = await readOfficeFile(word, "docx", {
				forEditableCopy: true,
				reviewWordChanges: true,
			});
			if (input.kind !== "document")
				throw new Error("Expected a Word document");
			const copy = trackedWordCopy(input);
			if (!copy?.body.richText) throw new Error("Expected a reviewable copy");
			expect(copy.body.richText.content).toMatchObject([
				{
					type,
					content: [
						{ content: [{ content: [{ text: "Parent" }] }, { type }] },
						{ content: [{ content: [{ text: "Sibling" }] }] },
					],
				},
			]);
			expect(copy.comments).toEqual([
				{
					authorName: "Reviewer",
					body: "Check the detail.",
					start: 7,
					text: "Child",
				},
			]);
			const exported = await buildOsOutputOfficeExport(
				"docx",
				copy.body,
				"List",
			);
			const xml = strFromU8(unzipSync(exported)["word/document.xml"]!);
			expect(xml).toMatch(
				/<w:ilvl w:val="1"\/>.*?<w:t[^>]*>Child<\/w:t>.*?<w:ins [^>]*><w:r><w:t[^>]*> today<\/w:t>/,
			);
		},
	);

	it("round-trips nested bullets, reviewed words, colors, a quote and a cell picture", async () => {
		const picture = { src: PNG, alt: "Example", width: 24, height: 24 };
		const word = await buildOsOutputOfficeExport(
			"docx",
			{
				kind: "document",
				blocks: [],
				includeTitleInWordExport: false,
				richText: {
					type: "doc",
					content: [
						{
							type: "table",
							content: [
								{
									type: "tableRow",
									content: [
										{
											type: "tableHeader",
											content: [
												{
													type: "paragraph",
													content: [{ type: "inlineImage", attrs: picture }],
												},
											],
										},
									],
								},
							],
						},
					],
				},
			},
			"Review",
		);
		const parts = unzipSync(word);
		const put = (path: string, xml: string) => {
			parts[path] = strToU8(xml);
		};
		const bullet = (level: number, runs: string) =>
			`<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr>${runs}</w:p>`;
		put(
			"word/document.xml",
			strFromU8(parts["word/document.xml"]!).replace(
				"<w:body>",
				`<w:body>
				${bullet(0, '<w:r><w:rPr><w:sz w:val="30"/><w:color w:val="FF0000"/></w:rPr><w:t>Check</w:t></w:r>')}
				${bullet(
					1,
					`<w:ins w:id="2" w:author="Ada"><w:r><w:t xml:space="preserve">Now </w:t></w:r></w:ins>
					<w:commentRangeStart w:id="1"/>
					<w:r><w:rPr><w:highlight w:val="yellow"/><w:color w:val="auto"/></w:rPr><w:t>Check</w:t></w:r>
					<w:commentRangeEnd w:id="1"/>
					<w:del w:id="3" w:author="Ada"><w:r><w:delText xml:space="preserve"> later</w:delText></w:r></w:del>`,
				)}
				${bullet(0, "<w:r><w:t>Done</w:t></w:r>")}
				<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr>
					<w:r><w:rPr><w:color w:val="auto" w:themeColor="text1"/><w:shd w:val="clear" w:fill="auto" w:themeFill="accent2" w:themeFillTint="80"/></w:rPr><w:t>Keep going</w:t></w:r>
				</w:p>`,
			),
		);
		const rel =
			"http://schemas.openxmlformats.org/officeDocument/2006/relationships";
		put(
			"word/_rels/document.xml.rels",
			strFromU8(parts["word/_rels/document.xml.rels"]!).replace(
				"</Relationships>",
				`<Relationship Id="rIdComments" Type="${rel}/comments" Target="comments.xml"/><Relationship Id="rIdTheme" Type="${rel}/theme" Target="theme/theme1.xml"/></Relationships>`,
			),
		);
		put(
			"word/comments.xml",
			`<w:comments xmlns:w="${WORD_NS}"><w:comment w:id="1" w:author="Reviewer"><w:p><w:r><w:t>Check this word.</w:t></w:r></w:p></w:comment></w:comments>`,
		);
		put(
			"word/theme/theme1.xml",
			'<a:theme><a:themeElements><a:clrScheme><a:accent1><a:srgbClr val="123456"/></a:accent1><a:accent2><a:srgbClr val="000000"/></a:accent2></a:clrScheme></a:themeElements></a:theme>',
		);
		put(
			"word/settings.xml",
			'<w:settings><w:clrSchemeMapping w:t1="accent1"/></w:settings>',
		);
		const read = (bytes: Uint8Array) =>
			readOfficeFile(bytes, "docx", {
				forEditableCopy: true,
				reviewWordChanges: true,
			});
		const input = await read(zipSync(parts));
		if (input.kind !== "document") throw new Error("Expected a document");
		expect(input.copyLosses).toMatchObject({
			listItems: 0,
			pictures: 0,
			comments: 1,
		});
		const copy = trackedWordCopy(input);
		expect(copy?.comments).toEqual([
			{
				authorName: "Reviewer",
				body: "Check this word.",
				start: "Check\n".length,
				text: "Check",
			},
		]);
		if (!copy) throw new Error("Expected the copy to keep tracked changes");
		expect(passageTextOf(copy.body.richText)).toBe(
			"Check\nCheck later\nDone\nKeep going\n\uFFFC",
		);
		const [list, quote, table] = copy.body.richText!.content;
		expect(list?.type).toBe("bulletList");
		expect(list?.content).toHaveLength(2);
		const [line, sublist] = list!.content![0]!.content!;
		expect(line?.content?.[0]).toMatchObject({
			text: "Check",
			marks: [
				{ type: "textStyle", attrs: { color: "#ff0000", fontSize: "20px" } },
			],
		});
		expect(sublist?.type).toBe("bulletList");
		expect(sublist?.content?.[0]?.content?.[0]?.content?.[0]).toMatchObject({
			text: "Check",
			marks: [{ type: "highlight", attrs: { color: "#ffff00" } }],
		});
		expect(quote?.type).toBe("blockquote");
		expect(
			table?.content?.[0]?.content?.[0]?.content?.[0]?.content,
		).toMatchObject([{ type: "inlineImage", attrs: picture }]);

		const exported = await buildOsOutputOfficeExport(
			"docx",
			copy.body,
			"Review",
		);
		const xml = strFromU8(unzipSync(exported)["word/document.xml"]!);
		expect(xml).toContain('<w:color w:val="ff0000"/>');
		expect(xml).toContain('<w:shd w:val="clear" w:fill="ffff00"/>');
		expect(xml).toContain('<w:color w:val="123456"/>');
		expect(xml).toContain('<w:shd w:val="clear" w:fill="7f7f7f"/>');
		expect(xml).toMatch(/<w:ins [^>]+><w:r><w:t[^>]*>Now <\/w:t>/);
		expect(xml).toMatch(
			/<w:del [^>]+><w:r><w:delText[^>]*> later<\/w:delText>/,
		);
		const reopened = await read(exported);
		if (reopened.kind !== "document") throw new Error("Expected a document");
		const roundTrip = trackedWordCopy(reopened);
		expect(roundTrip?.body.richText?.content).toEqual(
			copy.body.richText?.content,
		);
	});

	it("keeps an equation's numbers apart in Word and PowerPoint, and Word's fonts", async () => {
		const equation =
			"<m:oMath><m:r><m:t>2</m:t></m:r><m:f><m:num><m:r><m:t>4650</m:t></m:r></m:num><m:den><m:r><m:t>24</m:t></m:r></m:den></m:f></m:oMath>";
		const word = zipSync({
			"word/document.xml": strToU8(
				`<w:document><w:body><w:p><w:r><w:t>Per seat: </w:t></w:r>${equation}</w:p>` +
					'<w:p><w:r><w:rPr><w:rFonts w:ascii="Verdana"/></w:rPr><w:t>Other font</w:t></w:r></w:p>' +
					'<w:p><w:fldSimple w:instr=" =SUM(ABOVE) "><w:r><w:t>9</w:t></w:r></w:fldSimple></w:p></w:body></w:document>',
			),
			"word/styles.xml": strToU8(
				'<w:styles><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:rPr><w:rFonts w:ascii="Georgia"/></w:rPr></w:style></w:styles>',
			),
		});
		const uploaded = await readOfficeFile(word, "docx", {
			forEditableCopy: true,
		});
		expect(uploaded.copyLosses).toMatchObject({ equations: 1, fields: 1 });
		const parts = unzipSync(
			await buildOsOutputOfficeExport(
				"docx",
				normalizeOsOutputInput(editableCopyContent(uploaded)),
				"Costs",
			),
		);
		const body = strFromU8(parts["word/document.xml"]!);
		expect(body).toContain("Per seat: 2 4650/24");
		expect(body).toContain('<w:rFonts w:ascii="Verdana" w:hAnsi="Verdana"/>');
		expect(strFromU8(parts["word/styles.xml"]!)).toContain(
			'<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Georgia"',
		);

		const box = (text: string) =>
			`<p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:p>${text}</a:p></p:txBody></p:sp>`;
		const deck = await readOfficeFile(
			zipSync({
				"ppt/presentation.xml": strToU8(
					'<p:presentation xmlns:r="r"><p:sldIdLst><p:sldId r:id="s"/></p:sldIdLst><p:sldSz cx="1200" cy="675"/></p:presentation>',
				),
				"ppt/_rels/presentation.xml.rels": strToU8(
					'<Relationships><Relationship Id="s" Type="x/slide" Target="slides/slide1.xml"/></Relationships>',
				),
				"ppt/slides/slide1.xml": strToU8(
					`<p:sld><p:cSld><p:spTree><mc:AlternateContent><mc:Choice>${box(`<a:r><a:t>Per seat: </a:t></a:r><a14:m><m:oMathPara>${equation}</m:oMathPara></a14:m>`)}</mc:Choice>` +
						`<mc:Fallback>${box("<a:r><a:t> </a:t></a:r>")}</mc:Fallback></mc:AlternateContent></p:spTree></p:cSld></p:sld>`,
				),
			}),
			"pptx",
			{ forEditableCopy: true },
		);
		expect(deck).toMatchObject({
			copyLosses: { equations: 1 },
			slides: [{ elements: [{ text: "Per seat: 2 4650/24" }] }],
		});
	});

	it("imports real Word footnotes at their references and ignores separator notes", async () => {
		const reference = (id: number) =>
			`<w:r><w:footnoteReference w:id="${id}"/></w:r>`;
		const word = zipSync({
			"word/document.xml": strToU8(
				`<w:document><w:body><w:p><w:r><w:t>Pilot window</w:t></w:r>${reference(1)}${reference(-1)}${reference(0)}${reference(2)}${reference(99)}<w:r><w:t> confirmed</w:t></w:r></w:p>` +
					`<w:tbl><w:tr><w:tc><w:p>${reference(3)}</w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
			),
			"word/_rels/document.xml.rels": strToU8(
				`<Relationships><Relationship Id="note" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="notes.xml"/></Relationships>`,
			),
			"word/notes.xml": strToU8(
				`<w:footnotes>` +
					`<w:footnote w:id="3" w:type="normal"><w:p><w:r><w:footnoteRef/><w:t>Use channel 2.</w:t></w:r></w:p></w:footnote>` +
					`<w:footnote w:id="-1" w:type="separator"><w:p><w:r><w:separator/><w:t>Separator</w:t></w:r></w:p></w:footnote>` +
					`<w:footnote w:id="0" w:type="continuationSeparator"><w:p><w:r><w:continuationSeparator/><w:t>Continuation separator</w:t></w:r></w:p></w:footnote>` +
					`<w:footnote w:id="2" w:type="continuationNotice"><w:p><w:r><w:t>Continuation notice</w:t></w:r></w:p></w:footnote>` +
					`<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/><w:t>Only at high water.</w:t></w:r></w:p></w:footnote></w:footnotes>`,
			),
		});
		expect(
			await readOfficeFile(word, "docx", { forEditableCopy: true }),
		).toMatchObject({
			blocks: [
				{
					type: "paragraph",
					parts: [
						{ type: "text", text: "Pilot window" },
						{ type: "footnote", text: "Only at high water." },
						{ type: "text", text: " confirmed" },
					],
				},
				{
					type: "table",
					richCells: [
						{
							row: 0,
							column: 0,
							parts: [{ type: "footnote", text: "Use channel 2." }],
						},
					],
				},
			],
		});
	});

	it("exports an edited paragraph with its native Word footnote", async () => {
		const text = "Only at high water.\nCheck tide & wind.";
		const word = await buildOsOutputOfficeExport(
			"docx",
			{
				kind: "document",
				includeTitleInWordExport: false,
				blocks: [],
				richText: {
					type: "doc",
					content: [
						{
							type: "paragraph",
							content: [
								{ type: "text", text: "Pilot window edited" },
								{ type: "footnoteReference", attrs: { text } },
							],
						},
					],
				},
			},
			"Harbor",
		);
		const parts = unzipSync(word);
		const { "w:document": document } = readPart(parts, "word/document.xml");
		const runs = document["w:body"]["w:p"]["w:r"];
		expect(runs[0]["w:t"]["#text"]).toBe("Pilot window edited");
		expect(runs[1]["w:footnoteReference"]["@w:id"]).toBe("1");
		expect(
			readPart(parts, "word/footnotes.xml")["w:footnotes"]["w:footnote"],
		).toMatchObject({ "@w:id": "1" });
		expect(
			readPart(parts, "word/_rels/document.xml.rels").Relationships
				.Relationship,
		).toContainEqual(
			expect.objectContaining({
				"@Target": "footnotes.xml",
				"@Type":
					"http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes",
			}),
		);
		expect(
			readPart(parts, "[Content_Types].xml").Types.Override,
		).toContainEqual(
			expect.objectContaining({
				"@PartName": "/word/footnotes.xml",
				"@ContentType":
					"application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml",
			}),
		);
		expect(
			await readOfficeFile(word, "docx", { forEditableCopy: true }),
		).toMatchObject({
			blocks: [
				{
					type: "paragraph",
					parts: [
						{ type: "text", text: "Pilot window edited" },
						{ type: "footnote", text },
					],
				},
			],
		});
	});

	const documentPart = "word/document.xml";
	const wordBody = (body: string) =>
		`<w:document xmlns:w="${WORD_NS}"><w:body>${body}</w:body></w:document>`;
	const replacement = (before: string, after: string) =>
		`<w:del w:id="1"><w:r><w:delText>${before}</w:delText></w:r></w:del><w:ins w:id="2"><w:r><w:t>${after}</w:t></w:r></w:ins>`;

	it("keeps web and email addresses through a Word copy, export and second copy", async () => {
		const paragraph = (body: string, properties = "") =>
			`<w:p>${properties}${body}</w:p>`;
		const run = (text: string) =>
			`<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
		const link = (id: string, body: string) =>
			`<w:hyperlink r:id="${id}">${body}</w:hyperlink>`;
		const field = (kind: string) =>
			`<w:r><w:fldChar w:fldCharType="${kind}"/></w:r>`;
		const simple = (code: string, text: string) =>
			`<w:fldSimple w:instr="${code}">${run(text)}</w:fldSimple>`;
		const terms = "https://example.com/terms?a=1&b=2";
		const email = "mailto:desk@example.com?subject=Harbor";
		const schedule = "http://example.com/schedule#times";
		const original = zipSync({
			[documentPart]: strToU8(
				wordBody(
					paragraph(
						run("See ") +
							link(
								"terms",
								'<w:commentRangeStart w:id="4"/>' +
									run("terms") +
									'<w:commentRangeEnd w:id="4"/>',
							) +
							run(" for details."),
					) +
						`<w:tbl><w:tr><w:tc>${paragraph(simple("HYPERLINK &quot;" + email + "&quot;", "Email the desk"))}</w:tc></w:tr></w:tbl>` +
						paragraph(
							field("begin") +
								"<w:r><w:instrText> HYPER</w:instrText></w:r>" +
								'<w:r><w:instrText>LINK "http://example.com/schedule" \\l "times" </w:instrText></w:r>' +
								field("separate") +
								run("Check schedule") +
								field("end") +
								run("."),
							'<w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>',
						) +
						paragraph(
							link("script", run("Script")) +
								run(" / ") +
								simple(
									"HYPERLINK &quot;file:///local.txt&quot;",
									"Local file",
								) +
								run(" / ") +
								'<w:hyperlink w:anchor="Dock">' +
								run("Dock") +
								"</w:hyperlink>" +
								run(" / ") +
								simple("HYPERLINK \\l &quot;Dock&quot;", "Go to dock") +
								run(" / ") +
								link("missing", run("Missing")),
						),
				).replace(
					"<w:document ",
					'<w:document xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ',
				),
			),
			"word/numbering.xml": strToU8(
				'<w:numbering><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num></w:numbering>',
			),
			"word/_rels/document.xml.rels": strToU8(
				`<Relationships>
					<Relationship Id="terms" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" TargetMode="External" Target="${terms.replace("&", "&amp;")}"/>
					<Relationship Id="script" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" TargetMode="External" Target="javascript:void(0)"/>
					<Relationship Id="review" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>
				</Relationships>`,
			),
			"word/comments.xml": strToU8(
				`<w:comments><w:comment w:id="4" w:author="Alex Reed">${paragraph(run("Check the terms."))}</w:comment></w:comments>`,
			),
		});
		const options = { forEditableCopy: true };
		const input = await readOfficeFile(original, "docx", options);
		expect(input.copyLosses).toMatchObject({
			bookmarkLinks: 2,
			unsupportedLinks: 3,
		});
		const comments: NonNullable<Parameters<typeof editableCopyContent>[1]> = [];
		const copy = editableCopyContent(input, comments);
		if (copy.kind !== "document") throw new Error("Expected a document copy.");
		expect(comments).toEqual([
			{
				authorName: "Alex Reed",
				body: "Check the terms.",
				start: 4,
				text: "terms",
			},
		]);
		const linksIn = (node: OsRichTextNode): [string | undefined, unknown][] =>
			node.marks?.some((mark) => mark.type === "link")
				? [
						[
							node.text,
							node.marks.find((mark) => mark.type === "link")?.attrs?.href,
						],
					]
				: (node.content ?? []).flatMap(linksIn);
		const expected = [
			["terms", terms],
			["Email the desk", email],
			["Check schedule", schedule],
		];
		const check = (body: typeof copy) => {
			expect(linksIn(body.richText)).toEqual(expected);
			expect(body.richText.content.map((node) => node.type)).toEqual([
				"paragraph",
				"table",
				"orderedList",
				"paragraph",
			]);
			expect(body.blocks.at(-1)).toEqual({
				type: "paragraph",
				text: "Script / Local file / Dock / Go to dock / Missing",
			});
		};
		check(copy);
		const exported = await buildOsOutputOfficeExport("docx", copy, "Harbor");
		const back = editableCopyContent(
			await readOfficeFile(exported, "docx", options),
		);
		if (back.kind !== "document") throw new Error("Expected a document copy.");
		check(back);
	});

	it("keeps the address when linked text is inserted, deleted or reformatted", async () => {
		const href = "https://example.com/terms";
		const original = zipSync({
			[documentPart]: strToU8(
				wordBody(
					`<w:p><w:r><w:t xml:space="preserve">See </w:t></w:r><w:hyperlink r:id="terms">` +
						replacement("old", "new") +
						'<w:r><w:rPr><w:b/><w:rPrChange w:id="3"><w:rPr/></w:rPrChange></w:rPr><w:t xml:space="preserve"> terms</w:t></w:r>' +
						"</w:hyperlink></w:p>",
				),
			),
			"word/_rels/document.xml.rels": strToU8(
				`<Relationships><Relationship Id="terms" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" TargetMode="External" Target="${href}"/></Relationships>`,
			),
		});
		const options = { forEditableCopy: true, reviewWordChanges: true };
		const review = async (bytes: Uint8Array) => {
			const content = await readOfficeFile(bytes, "docx", options);
			return content.kind === "document" ? trackedWordCopy(content) : null;
		};
		const copy = await review(original);
		const mark = expect.objectContaining({
			type: "link",
			attrs: expect.objectContaining({ href }),
		});
		expect(copy?.body.richText.content[0]?.content).toContainEqual(
			expect.objectContaining({
				text: "old terms",
				marks: expect.arrayContaining([mark]),
			}),
		);
		expect(copy?.body.suggested?.content[0]?.content).toEqual([
			expect.objectContaining({ text: "See " }),
			expect.objectContaining({
				text: "old",
				marks: expect.arrayContaining([
					mark,
					expect.objectContaining({ type: "suggestDelete" }),
				]),
			}),
			expect.objectContaining({
				text: "new",
				marks: expect.arrayContaining([
					mark,
					expect.objectContaining({ type: "suggestInsert" }),
				]),
			}),
			expect.objectContaining({
				text: " terms",
				marks: expect.arrayContaining([
					mark,
					expect.objectContaining({ type: "suggestFormat" }),
				]),
			}),
		]);
		if (!copy) throw new Error("Expected a reviewable copy.");
		const exported = await buildOsOutputOfficeExport(
			"docx",
			copy.body,
			"Terms",
		);
		expect((await review(exported))?.body.richText).toEqual(copy.body.richText);
	});

	it("copies tracked changes as suggestions and leaves them out of what agents read", async () => {
		const xml = wordBody(
			`<w:p><w:r><w:t xml:space="preserve">Release limit: </w:t></w:r><w:commentRangeStart w:id="4"/>${replacement("$9000", "$3000")}<w:commentRangeEnd w:id="4"/><w:r><w:commentReference w:id="4"/></w:r></w:p>` +
				`<w:tbl><w:tr><w:tc><w:p>${replacement("30 days", "10 days")}</w:p></w:tc></w:tr></w:tbl>`,
		);
		const original = zipSync({
			[documentPart]: strToU8(xml),
			"word/_rels/document.xml.rels": strToU8(
				`<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>`,
			),
			"word/comments.xml": strToU8(
				`<w:comments><w:comment w:id="4" w:author="Alex Reed"><w:p><w:r><w:t>Check this amount.</w:t></w:r></w:p></w:comment></w:comments>`,
			),
		});
		const originalBytes = original.slice();
		const proposed = [
			{ type: "paragraph", text: "Release limit: $3000" },
			{ type: "table", rows: [["10 days"]] },
		];
		const previous = [
			{ type: "paragraph", text: "Release limit: $9000" },
			{ type: "table", rows: [["30 days"]] },
		];
		const extract = await readOfficeFile(original, "docx");
		expect(extract).toMatchObject({ blocks: proposed });
		expect(extract).not.toHaveProperty("blocks.0.comments");
		expect(extract).not.toHaveProperty("wordRevisions");
		expect(JSON.stringify(officeExtractBlocks(extract))).not.toMatch(
			/\$9000|30 days|Check this amount/,
		);
		const reviewed = await readOfficeFile(original, "docx", {
			forEditableCopy: true,
			reviewWordChanges: true,
		});
		expect(reviewed).toMatchObject({
			blocks: proposed,
			wordRevisions: { previousBlocks: previous },
		});
		if (
			reviewed.kind !== "document" ||
			typeof reviewed.wordRevisions !== "object"
		)
			throw new Error("Expected both Word review states.");
		expect(() => editableCopyContent(reviewed)).toThrow(/tracked/i);
		const copy = trackedWordCopy(reviewed);
		expect(copy?.comments).toEqual([
			{
				authorName: "Alex Reed",
				body: "Check this amount.",
				start: 15,
				text: "$9000",
			},
		]);
		expect(copy?.body.blocks).toMatchObject([
			{ type: "paragraph", text: "Release limit: $9000" },
			{ type: "table", headers: ["30 days"] },
		]);
		expect(original).toEqual(originalBytes);
	});

	it("keeps empty template fields through Word and back, and text typed over them as text", async () => {
		const text = (value: string, ...marks: string[]) => ({
			type: "text",
			text: value,
			...(marks.length ? { marks: marks.map((type) => ({ type })) } : {}),
		});
		const line = (...content: ReturnType<typeof text>[]) => ({
			type: "paragraph",
			content,
		});
		const richText = {
			type: "doc" as const,
			content: [
				line(text("{{Customer}}")),
				line(
					text("Total: "),
					text("{{Total|number}}", "bold"),
					text(" due {{Due|date}}"),
				),
				{
					type: "table",
					content: [["Work"], ["{{Address|lines}}"]].map((cells, row) => ({
						type: "tableRow",
						content: cells.map((cell) => ({
							type: row ? "tableCell" : "tableHeader",
							content: [line(text(cell))],
						})),
					})),
				},
			],
		};
		const word = await buildOsOutputOfficeExport(
			"docx",
			{
				kind: "document",
				richText,
				blocks: [],
				includeTitleInWordExport: false,
			},
			"Offer",
		);
		const again = async (change = (xml: string) => xml) => {
			const parts = unzipSync(word);
			parts[documentPart] = strToU8(change(strFromU8(parts[documentPart]!)));
			const file = await readOfficeFile(zipSync(parts), "docx", {
				forEditableCopy: true,
			});
			const copy = editableCopyContent(file);
			if (copy.kind !== "document") throw new Error("Expected a document");
			return { file, texts: JSON.stringify(copy.richText) };
		};
		const same = await again();
		for (const written of [
			'{"type":"text","text":"{{Customer}}"}',
			'"text":"{{Total|number}}","marks":[{"type":"bold"}]',
			'"text":"{{Due|date}}"',
			'"text":"{{Address|lines}}"',
		])
			expect(same.texts).toContain(written);
		expect(JSON.stringify(same.file)).not.toContain("{{");
		expect(strFromU8(unzipSync(word)[documentPart]!)).not.toContain("{{");
		const typed = await again((xml) =>
			xml.replace(">Total</w:t>", ">1,250</w:t>"),
		);
		expect(typed.texts).toContain('"text":"1,250"');
		expect(typed.texts).not.toContain("Total|number");
	});

	it("round-trips an empty Word footer field and page numbers into a fillable template", async () => {
		for (const { token, kind, part, look } of [
			{
				token: "{{Offer number}}",
				kind: "text",
				part: "word/footer1.xml",
				look: undefined,
			},
			{
				token: "{{Offer number|number}}",
				kind: "number",
				part: "word/header1.xml",
				look: { footer: ["Company details"] },
			},
		] as const) {
			const footer = `Offer ${token}`;
			const origin = {
				kind: "document" as const,
				blocks: [],
				appearance: {
					typeface: "sans" as const,
					wide: false,
					footer,
					pageNumbers: true,
					...(look && { look: { footer: [...look.footer] } }),
				},
			};
			const word = await buildOsOutputOfficeExport("docx", origin, "Offer");
			const parts = unzipSync(word);
			const xml = strFromU8(parts[part]!);
			expect(xml.match(/<w:sdt>/g)).toHaveLength(1);
			expect(xml).not.toContain("{{");
			expect(strFromU8(parts["word/footer1.xml"]!)).toContain(
				'w:instr=" PAGE "',
			);

			const copyFrom = async (bytes: Uint8Array) => {
				const file = await readOfficeFile(bytes, "docx", {
					forEditableCopy: true,
				});
				const copy = editableCopyContent(file);
				if (copy.kind !== "document") throw new Error("Expected a document");
				return copy;
			};
			const copy = await copyFrom(word);
			expect(copy.appearance).toMatchObject({ footer, pageNumbers: true });
			expect(documentFields(copy)).toEqual([{ name: "Offer number", kind }]);
			expect(
				fillDocumentFields(copy, { "Offer number": "1250" }).appearance?.footer,
			).toBe("Offer 1250");
			expect(readableDocument(copy).appearance?.footer).toBe(
				"Offer Offer number",
			);

			// Even text identical to the placeholder is literal after the flag is cleared.
			parts[part] = strToU8(xml.replace("<w:showingPlcHdr/>", ""));
			const typed = await copyFrom(zipSync(parts));
			expect(typed.appearance?.footer).toBe("Offer Offer number");
			expect(documentFields(typed)).toEqual([]);
		}
	});

	it("keeps every kind of suggested change through Word and back", async () => {
		const [ada, ben] = ["Ada", "Ben"].map((name) => ({
			by: `word:${name}`,
			name,
			at: "2026-12-01T10:00:00Z",
		}));
		const text = (value: string, ...marks: [string, unknown][]) => ({
			type: "text",
			text: value,
			...(marks.length
				? { marks: marks.map(([type, attrs]) => ({ type, attrs })) }
				: {}),
		});
		const added = (value: string, who = ada) =>
			text(value, ["suggestInsert", who]);
		const gone = (value: string, who = ada) =>
			text(value, ["suggestDelete", who]);
		const line = (suggest: unknown, ...content: unknown[]) => ({
			type: "paragraph",
			...(suggest ? { attrs: { suggest } } : {}),
			content,
		});
		const table = (suggest: unknown, cell: unknown) => ({
			type: "table",
			...(suggest ? { attrs: { suggest } } : {}),
			content: [
				{
					type: "tableRow",
					content: [{ type: "tableHeader", content: [cell] }],
				},
			],
		});
		const nodes = [
			// Words, also by two people at once.
			line(
				null,
				text("The pilot "),
				gone("ends"),
				added("starts", ben),
				text(" in "),
				text("early ", ["suggestInsert", ada], ["suggestDelete", ben]),
				text("May."),
			),
			// A line split in two, and two lines made one.
			line(null, text("First half")),
			line({ insert: ada }, text("second half.")),
			line({ delete: ben }, text("Joined to it.")),
			// New lines, also in a row, and one of another kind before a kept one.
			line({ insert: ada }, added("New one.")),
			{
				type: "heading",
				attrs: { level: 2, suggest: { insert: ada } },
				content: [added("New heading")],
			},
			line(null, text("Kept.")),
			line({ delete: ada }, gone("Old one.")),
			table(null, line(null, text("Rate "), added("2026"))),
			line(null, text("Between.")),
			// Other formatting of words and of a line.
			line(
				null,
				text("Read "),
				text(
					"this",
					["bold", undefined],
					["suggestFormat", { ...ben, was: '[{"type":"italic"}]' }],
				),
				text(" first."),
			),
			{
				type: "heading",
				attrs: {
					level: 3,
					suggest: {
						format: { ...ada, was: { type: "paragraph", attrs: {} } },
					},
				},
				content: [text("Now a heading")],
			},
			// One row of a table is new and one goes.
			{
				type: "table",
				content: [
					["Kept"],
					["Row added", { insert: ada }],
					["Row gone", { delete: ben }],
				].map(([value, suggest], index) => ({
					type: "tableRow",
					...(suggest ? { attrs: { suggest } } : {}),
					content: [
						{
							type: index ? "tableCell" : "tableHeader",
							content: [line(null, text(value as string))],
						},
					],
				})),
			},
			line(null, text("Columns next.")),
			// One column of a table is new and one goes.
			{
				type: "table",
				content: ["tableHeader", "tableCell"].map((type, row) => ({
					type: "tableRow",
					content: [null, { insert: ada }, { delete: ben }].map(
						(suggest, column) => ({
							type,
							...(suggest ? { attrs: { suggest } } : {}),
							content: [line(null, text(`Cell ${row}${column}`))],
						}),
					),
				})),
			},
			line(null, text("After it.")),
			table({ insert: ben }, line(null, text("New table"))),
			// The last line of a document.
			line(null, text("Near the end.")),
			line({ insert: ben }, added("The end.", ben)),
		] as OsRichTextNode[];
		const doc = documentSchema().nodeFromJSON({ type: "doc", content: nodes });
		doc.check();
		const { richText, suggested } = savedText(doc, {});
		const word = await buildOsOutputOfficeExport(
			"docx",
			{
				kind: "document",
				includeTitleInWordExport: false,
				blocks: blocksFromRichText(richText),
				richText,
				suggested,
			},
			"Pilot",
		);
		const back = await readOfficeFile(word, "docx", {
			forEditableCopy: true,
			reviewWordChanges: true,
		});
		if (back.kind !== "document") throw new Error("Expected a document.");
		const copy = trackedWordCopy(back);
		// A new table is written with its rows and its words marked as new.
		const seen = (content: unknown) =>
			suggestionsIn(documentSchema().nodeFromJSON(content)).map(
				({ name, added, removed }) => [name, added, removed],
			);
		expect(copy && seen(copy.body.suggested)).toEqual(seen(suggested));
		expect(copy?.body.blocks).toEqual(blocksFromRichText(richText));
	});

	it("blocks flattening structural edits or revisions in omitted parts, but not tracking settings alone", async () => {
		const options = { reviewWordChanges: true };
		const body = `<w:p><w:r><w:t>Visible</w:t></w:r></w:p>`;
		const structural = zipSync({
			[documentPart]: strToU8(
				wordBody(
					body +
						`<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Kept cell</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:cellMerge w:id="4" w:vMerge="rest"/><w:cellDel w:id="3"/></w:tcPr><w:p><w:r><w:t>Deleted cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`,
				),
			),
		});
		expect(await readOfficeFile(structural, "docx")).toMatchObject({
			blocks: [
				{ type: "paragraph", text: "Visible" },
				{ type: "table", rows: [["Kept cell"]] },
			],
		});
		expect(await readOfficeFile(structural, "docx", options)).toHaveProperty(
			"wordRevisions",
			"requiresWord",
		);
		const trackedHeader = zipSync({
			[documentPart]: strToU8(wordBody(body)),
			"word/_rels/document.xml.rels": strToU8(
				`<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/></Relationships>`,
			),
			"word/header1.xml": strToU8(
				`<w:hdr><w:p>${replacement("Old", "New")}</w:p></w:hdr>`,
			),
		});
		expect(await readOfficeFile(trackedHeader, "docx", options)).toHaveProperty(
			"wordRevisions",
			"requiresWord",
		);
		const trackedFootnote = zipSync({
			[documentPart]: strToU8(
				wordBody('<w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>'),
			),
			"word/footnotes.xml": strToU8(
				`<w:footnotes><w:footnote w:id="1"><w:p>${replacement("Old", "New")}</w:p></w:footnote></w:footnotes>`,
			),
		});
		expect(
			await readOfficeFile(trackedFootnote, "docx", {
				...options,
				forEditableCopy: true,
			}),
		).toHaveProperty("wordRevisions", "requiresWord");
		const settings = zipSync({
			[documentPart]: strToU8(wordBody(body)),
			"word/settings.xml": strToU8(
				"<w:settings><w:trackRevisions/></w:settings>",
			),
		});
		expect(await readOfficeFile(settings, "docx", options)).not.toHaveProperty(
			"wordRevisions",
		);
	});

	it("round-trips a Word gridSpan with a neighboring header and the row below", async () => {
		const row = (cells: string[], header = false) => ({
			type: "tableRow",
			content: cells.map((text, index) => ({
				type: header ? "tableHeader" : "tableCell",
				...(header && index === 0 ? { attrs: { colspan: 2 } } : {}),
				content: [{ type: "paragraph", content: [{ type: "text", text }] }],
			})),
		});
		const word = await buildOsOutputOfficeExport(
			"docx",
			{
				kind: "document",
				blocks: [],
				includeTitleInWordExport: false,
				richText: {
					type: "doc",
					content: [
						{
							type: "table",
							content: [
								row(["Dock roster", "Notes"], true),
								row(["Dock 1", "Dock 2", "Open"]),
							],
						},
					],
				},
			},
			"Harbor",
		);
		expect(
			await readOfficeFile(word, "docx", { forEditableCopy: true }),
		).toMatchObject({
			blocks: [
				{
					type: "table",
					rows: [
						["Dock roster", "Notes"],
						["Dock 1", "Dock 2", "Open"],
					],
					columnSpans: [
						[2, 1],
						[1, 1, 1],
					],
				},
			],
		});
	});

	it("keeps every Word table row complete below a cell merged downwards, with a footer and page number", async () => {
		const cell = (text: string, attrs = {}) => ({
			type: "tableCell",
			attrs,
			content: [{ type: "paragraph", content: [{ type: "text", text }] }],
		});
		const word = unzipSync(
			await buildOsOutputOfficeExport(
				"docx",
				{
					kind: "document",
					blocks: [],
					appearance: {
						typeface: "sans",
						wide: false,
						footer: "Offer & terms",
						pageNumbers: true,
					},
					richText: {
						type: "doc",
						content: [
							{
								type: "table",
								content: [
									{
										type: "tableRow",
										content: [cell("Dock", { rowspan: 2 }), cell("Rope")],
									},
									{ type: "tableRow", content: [cell("Lamp")] },
								],
							},
						],
					},
				},
				"Harbor",
			),
		);
		const text = (name: string) => new TextDecoder().decode(word[name]);
		const rows = text("word/document.xml").match(/<w:tr>.*?<\/w:tr>/g)!;
		expect(rows.map((row) => row.match(/<w:tc>/g)!.length)).toEqual([2, 2]);
		expect(rows[1]).toContain("<w:vMerge/>");
		expect(text("word/footer1.xml")).toContain("Offer &amp; terms");
		expect(text("word/footer2.xml")).toContain(" PAGE ");
	});

	it.each([
		{
			pages: "single landscape",
			sections: ["explicit"],
			landscape: true,
			mixed: false,
		},
		{
			pages: "all landscape",
			sections: ["wide", "wide"],
			landscape: true,
			mixed: false,
		},
		{
			pages: "mixed",
			sections: ["wide", "tall"],
			landscape: false,
			mixed: true,
		},
		{ pages: "portrait", sections: ["tall"], landscape: false, mixed: false },
	])(
		"exports an editable copy of $pages Word pages in the expected orientation",
		async ({ sections, landscape, mixed }) => {
			const section = (page: string) =>
				`<w:sectPr><w:pgSz ${page === "tall" ? 'w:w="12240" w:h="15840"' : 'w:w="15840" w:h="12240"'}${page === "explicit" ? ' w:orient="landscape"' : ""}/></w:sectPr>`;
			const xml = wordBody(
				sections
					.slice(0, -1)
					.map(
						(page) =>
							`<w:p><w:pPr>${section(page)}</w:pPr><w:r><w:t>First section</w:t></w:r></w:p>`,
					)
					.join("") +
					"<w:p><w:r><w:t>Last section</w:t></w:r></w:p>" +
					section(sections.at(-1)!),
			);
			const source = await readOfficeFile(
				zipSync({ [documentPart]: strToU8(xml) }),
				"docx",
				{ forEditableCopy: true },
			);
			expect(Boolean(source.copyLosses?.mixedPageOrientation)).toBe(mixed);
			const copy = normalizeOsOutputInput(editableCopyContent(source));
			if (copy.kind !== "document") throw new Error("Expected a Word copy");
			expect(copy.appearance?.look?.orientation).toBe(
				landscape ? "landscape" : undefined,
			);
			const html = renderOsOutputHtml(
				{ kind: "document", title: "Copy" },
				{ revision: 1, content: copy, createdAt: "" },
			);
			expect(html.includes("@page{size:A4 landscape;")).toBe(landscape);
			if (landscape)
				expect(html).toContain(
					'data-text-width="257mm" data-text-height="170mm"',
				);
			const exported = await buildOsOutputOfficeExport("docx", copy, "Copy");
			const result = strFromU8(unzipSync(exported)[documentPart]!);
			expect(result).toContain(
				landscape
					? '<w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>'
					: '<w:pgSz w:w="11906" w:h="16838"/>',
			);
		},
	);

	it("copies the visible first Word header into the letterhead and round-trips it once", async () => {
		const paragraph = (text: string) =>
			`<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
		const firstHeader =
			`<w:hdr><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Harbor &amp; Co</w:t><w:br/><w:t>7 Dock Road</w:t></w:r></w:p></w:tc>` +
			`<w:tc><w:p><w:r><w:drawing><wp:inline><wp:extent cx="1143000" cy="1143000"/><a:blip r:embed="logo"/></wp:inline></w:drawing></w:r></w:p></w:tc></w:tr></w:tbl>` +
			`<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Private</w:t></w:r><w:r><w:rPr><w:rStyle w:val="Hidden"/></w:rPr><w:t>Internal</w:t></w:r></w:p><w:p/>` +
			`<w:p><w:r><w:t>Page </w:t></w:r><w:fldSimple w:instr="PAGE"><w:r><w:t>38</w:t></w:r></w:fldSimple></w:p>` +
			`<w:p><w:r><w:fldChar w:fldCharType="begin"/><w:instrText>PAGE</w:instrText><w:fldChar w:fldCharType="separate"/><w:t>39</w:t><w:fldChar w:fldCharType="end"/></w:r></w:p></w:hdr>`;
		const read = (firstSection: string, trailingSection = "") =>
			readOfficeFile(
				zipSync({
					"word/document.xml": strToU8(
						`<w:document><w:body>${paragraph("Offer details")}${firstSection}${trailingSection}</w:body></w:document>`,
					),
					"word/_rels/document.xml.rels": strToU8(
						`<Relationships><Relationship Id="first" Type="word/header" Target="pages/cover.xml"/><Relationship Id="default" Type="word/header" Target="header.xml"/></Relationships>`,
					),
					"word/styles.xml": strToU8(
						`<w:styles><w:style w:styleId="Hidden"><w:rPr><w:vanish/></w:rPr></w:style></w:styles>`,
					),
					"word/pages/cover.xml": strToU8(firstHeader),
					"word/pages/_rels/cover.xml.rels": strToU8(
						`<Relationships><Relationship Id="logo" Type="word/image" Target="../media/logo.png"/></Relationships>`,
					),
					"word/header.xml": strToU8(
						`<w:hdr>${paragraph("Later pages " + "a".repeat(600))}<w:p><w:r><w:pict><v:shape id="PowerPlusWaterMarkObject1"><v:textpath string="DRAFT"/></v:shape></w:pict></w:r></w:p></w:hdr>`,
					),
					"word/media/logo.png": Uint8Array.from(
						atob(PNG.split(",")[1]!),
						(byte) => byte.charCodeAt(0),
					),
				}),
				"docx",
				{ forEditableCopy: true },
			);
		const first = `<w:headerReference w:type="first" r:id="first"/>`;
		const standard = `<w:headerReference w:type="default" r:id="default"/>`;
		const source = await read(
			`<w:p><w:pPr><w:sectPr>${first}${standard}<w:titlePg/></w:sectPr></w:pPr></w:p>`,
			`<w:sectPr>${standard}</w:sectPr>`,
		);
		expect(source.copyLosses).toMatchObject({ headers: 1, watermarks: 1 });
		expect(source.copyLosses).not.toHaveProperty("headerLayout");
		const copy = normalizeOsOutputInput(editableCopyContent(source));
		const look = {
			logo: { src: PNG, width: 120, position: "right" },
			letterhead: "Harbor & Co\n7 Dock Road",
		};
		expect(copy).toMatchObject({ appearance: { look } });
		const html = renderOsOutputHtml(
			{ kind: "document", title: "Offer" },
			{ content: copy, revision: 1, createdAt: "2026-01-01" },
		);
		expect(html).toContain(
			`<header class="doc-letterhead" data-logo="right"><img src="${PNG}" alt="" style="width:120px"><div>Harbor &amp; Co\n7 Dock Road</div></header>`,
		);

		const exported = await buildOsOutputOfficeExport("docx", copy, "Offer");
		const reopened = await readOfficeFile(exported, "docx", {
			forEditableCopy: true,
		});
		expect(reopened).toMatchObject({
			wordAppearance: { look },
			copyLosses: { headers: 0 },
			blocks: [{ type: "paragraph", text: "Offer details" }],
		});
		const defaultSource = await read(
			`<w:sectPr>${standard}<w:titlePg w:val="0"/></w:sectPr>`,
		);
		expect(defaultSource.copyLosses).toMatchObject({
			headers: 0,
			headerLayout: 1,
			watermarks: 1,
		});
		expect(defaultSource).toMatchObject({
			wordAppearance: {
				look: { letterhead: ("Later pages " + "a".repeat(600)).slice(0, 600) },
			},
		});
		expect(await read("<w:sectPr/>")).not.toHaveProperty("wordAppearance");
	});

	it("keeps a Word footer and live page field without copying cached numbers or first-page text", async () => {
		const word = zipSync({
			"word/document.xml": strToU8(
				`<w:document><w:body><w:p><w:r><w:t>Proposal</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="h"/><w:footerReference w:type="default" r:id="f"/><w:footerReference w:type="first" r:id="cover"/><w:titlePg/></w:sectPr></w:body></w:document>`,
			),
			"word/_rels/document.xml.rels": strToU8(
				`<Relationships><Relationship Id="h" Type="word/header" Target="header.xml"/><Relationship Id="f" Type="word/footer" Target="terms.xml"/><Relationship Id="cover" Type="word/footer" Target="cover.xml"/></Relationships>`,
			),
			"word/header.xml": strToU8(
				"<w:hdr><w:p><w:r><w:t>Header</w:t></w:r></w:p></w:hdr>",
			),
			"word/cover.xml": strToU8(
				"<w:ftr><w:p><w:r><w:t>Cover only</w:t></w:r></w:p></w:ftr>",
			),
			"word/terms.xml": strToU8(
				`<w:ftr><w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Internal note</w:t></w:r><w:r><w:t>Harbor &amp; Co</w:t><w:tab/><w:t>Page </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PA</w:instrText></w:r><w:r><w:instrText>GE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t> of </w:t></w:r><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>4</w:t></w:r></w:fldSimple></w:p></w:ftr>`,
			),
		});
		const source = await readOfficeFile(word, "docx", {
			forEditableCopy: true,
		});
		expect(source.copyLosses).toMatchObject({
			headers: 1,
			footers: 0,
			firstPageFooter: 1,
			pageTotals: 1,
		});
		const copy = editableCopyContent(source);
		const appearance = { footer: "Harbor & Co", pageNumbers: true };
		expect(copy).toMatchObject({ appearance });
		const out = await buildOsOutputOfficeExport("docx", copy, "Proposal");
		const reopened = await readOfficeFile(out, "docx", {
			forEditableCopy: true,
		});
		expect(reopened).toMatchObject({
			wordAppearance: appearance,
			copyLosses: { headers: 0, footers: 0 },
		});
		expect(reopened.copyLosses).not.toHaveProperty("firstPageFooter");
		expect(reopened.copyLosses).not.toHaveProperty("pageTotals");
	});

	it("puts a company's look into Word's own first page, footer and styles", async () => {
		const file = unzipSync(
			await buildOsOutputOfficeExport(
				"docx",
				{
					kind: "document",
					blocks: [],
					richText: {
						type: "doc",
						content: [
							{
								type: "heading",
								attrs: { level: 1 },
								content: [{ type: "text", text: "Offer" }],
							},
						],
					},
					appearance: {
						typeface: "sans",
						wide: false,
						pageNumbers: true,
						look: {
							logo: { src: PNG, width: 120, position: "right" },
							letterhead: "Lindenhof Gardens Ltd\n1 Mill Lane",
							footer: ["Mill Lane", "", "Bank & Co"],
							headingFont: "Lora",
							headingColor: "#1f5c3a",
							margins: { top: 20, right: 20, bottom: 20, left: 25.4 },
						},
					},
				},
				"File name",
			),
		);
		const text = (name: string) => strFromU8(file[name]!);
		const parts = Object.keys(file).filter((name) =>
			/^word\/(header|footer)\d*\.xml$/.test(name),
		);
		const document = text("word/document.xml");
		expect(document).toContain("<w:titlePg/>");
		expect(document).not.toContain("File name");
		expect(document).toContain('w:left="1440"');
		// The letterhead stands on the first page only, the footer on every page.
		const holding = (words: string) =>
			parts.filter((name) => text(name).includes(words)).length;
		expect(holding("1 Mill Lane")).toBe(1);
		expect(holding("Bank &amp; Co")).toBe(2);
		expect(text("word/styles.xml")).toMatch(
			/w:styleId="Heading1"[\s\S]*?Lora[\s\S]*?1F5C3A/i,
		);
	});

	it("reads back an editable Word picture inside its paragraph, mixed emphasis and a page break", async () => {
		const word = await buildOsOutputOfficeExport(
			"docx",
			{
				kind: "document",
				includeTitleInWordExport: false,
				blocks: [],
				richText: {
					type: "doc",
					content: [
						{
							type: "paragraph",
							content: [
								{
									type: "text",
									text: "Before",
									marks: [{ type: "bold" }, { type: "italic" }],
								},
								{
									type: "text",
									text: " now",
									marks: [{ type: "underline" }, { type: "strike" }],
								},
								{ type: "inlineImage", attrs: { src: PNG, alt: "Example" } },
								{ type: "text", text: "after" },
								{ type: "text", text: "2", marks: [{ type: "superscript" }] },
								{
									type: "text",
									text: "big",
									marks: [
										{
											type: "textStyle",
											attrs: { fontSize: "24px", color: "palette:red" },
										},
										{ type: "highlight", attrs: { color: "palette:yellow" } },
									],
								},
								{
									type: "text",
									text: "usual",
									marks: [{ type: "textStyle", attrs: { fontSize: "16px" } }],
								},
							],
						},
						{ type: "pageBreak" },
					],
				},
			},
			"Filename",
		);
		expect(
			await readOfficeFile(word, "docx", { forEditableCopy: true }),
		).toMatchObject({
			blocks: [
				{
					type: "paragraph",
					parts: [
						{ type: "text", text: "Before", marks: ["bold", "italic"] },
						{ type: "text", text: " now", marks: ["underline", "strike"] },
						{ type: "picture", picture: { src: PNG, alt: "Example" } },
						{ type: "text", text: "after" },
						{ type: "text", text: "2", marks: ["superscript"] },
						{
							type: "text",
							text: "big",
							marks: ["size:24", "color:#962e2e", "highlight:#fbefc4"],
						},
						{ type: "text", text: "usual" },
					],
				},
				{ type: "paragraph", parts: [{ type: "pageBreak" }] },
			],
		});
	});

	it("keeps a picture's caption with it and reads both back where they stood", async () => {
		const word = await buildOsOutputOfficeExport(
			"docx",
			{
				kind: "document",
				blocks: [],
				richText: {
					type: "doc",
					content: [
						{ type: "image", attrs: { src: PNG, textAlign: "center" } },
						{
							type: "paragraph",
							attrs: { caption: true, textAlign: "center" },
							content: [{ type: "text", text: "The site" }],
						},
					],
				},
			},
			"Offer",
		);
		expect(
			strFromU8(unzipSync(word)["word/document.xml"]!).match(/<w:keepNext\/>/g),
		).toHaveLength(1);
		const file = await readOfficeFile(word, "docx", { forEditableCopy: true });
		const copy = editableCopyContent(file);
		if (copy.kind !== "document") throw new Error("Expected document");
		expect(copy.richText.content.slice(-2)).toMatchObject([
			{ attrs: { textAlign: "center" }, content: [{ type: "inlineImage" }] },
			{
				attrs: { textAlign: "center", caption: true },
				content: [{ text: "The site" }],
			},
		]);
	});

	it("writes a table of contents Word can update and reads it back as one", async () => {
		const heading = (text: string, attrs: object) => ({
			type: "heading",
			attrs: { ...attrs },
			content: [{ type: "text", text }],
		});
		const word = await buildOsOutputOfficeExport(
			"docx",
			{
				kind: "document",
				blocks: [],
				richText: {
					type: "doc",
					content: [
						heading("Offer", { level: 1, variant: "title" }),
						{ type: "tableOfContents" },
						heading("Price", { level: 1 }),
						heading("Terms", { level: 2 }),
					],
				},
			},
			"Offer",
		);
		const xml = strFromU8(unzipSync(word)["word/document.xml"]!);
		// Word drops a whole table of contents whose fields do not pair up.
		expect(xml.match(/fldCharType="begin"/g)).toHaveLength(3);
		expect(xml.match(/fldCharType="end"/g)).toHaveLength(3);
		for (const [, anchor] of xml.matchAll(/w:anchor="([^"]+)"/g))
			expect(xml).toContain(`w:name="${anchor}"`);
		const { blocks } = (await readOfficeFile(word, "docx", {
			forEditableCopy: true,
		})) as { blocks: { type: string; text: string }[] };
		expect(blocks.map(({ type, text }) => [type, text])).toEqual([
			["heading", "Offer"],
			["tableOfContents", ""],
			["heading", "Price"],
			["heading", "Terms"],
		]);
	});

	it("reads a native PowerPoint table, picture and notes on their own slide", async () => {
		const presentation = normalizeOsOutputInput({
			kind: "presentation",
			slides: [
				{ title: "First", bullets: [] },
				{ title: "Second", bullets: [], notes: "Confirm the lead" },
			],
		});
		if (presentation.kind !== "presentation" || !presentation.deck)
			throw new Error("Expected a slide deck");
		const rows = [
			["Dock", "Lead"],
			["East\nAnnex", "Mia"],
			["West", ""],
		];
		const wideRow = Array.from(
			{ length: OS_SLIDE_TABLE_MAX_COLUMNS + 1 },
			(_, index) => `C${index + 1}`,
		);
		presentation.deck.slides[1]!.elements.push(
			{
				id: "picture",
				type: "image",
				src: PNG,
				text: "Example",
				x: 100,
				y: 150,
				width: 120,
				height: 120,
				style: {},
			},
			{
				id: "table",
				type: "table",
				x: 300,
				y: 150,
				width: 400,
				height: 120,
				props: { rows },
				style: {},
			},
			{
				id: "wide",
				type: "table",
				x: 100,
				y: 300,
				width: 1_000,
				height: 40,
				props: { rows: [wideRow] },
				style: {},
			},
		);
		const pptx = await buildOsOutputOfficeExport(
			"pptx",
			presentation,
			"Filename",
		);
		const read = await readOfficeFile(pptx, "pptx", { forEditableCopy: true });
		expect(read.copyLosses).toMatchObject({ tables: 1, mergedRanges: 0 });
		expect(read.kind === "slides" && read.slides).toMatchObject([
			{ title: "", text: ["First"], background: "#ffffff" },
			{
				title: "",
				text: ["Second", wideRow.join(" | ")],
				background: "#ffffff",
				tables: [rows],
				notes: "Confirm the lead",
				pictures: [{ src: PNG, alt: "Example", width: 1, height: 1 }],
				elements: [
					{ text: "Second" },
					{ type: "image", x: 100, y: 150, width: 120, height: 120 },
					{ type: "table", x: 300, y: 150, width: 400, height: 120 },
					{ type: "text", text: wideRow.join(" | "), y: 300 },
				],
			},
		]);
		const extract = await readOfficeFile(pptx, "pptx");
		expect(extract.kind === "slides" && extract.slides[1]).toEqual({
			title: "",
			background: "#ffffff",
			text: [
				"Second",
				"Dock | Lead",
				"East Annex | Mia",
				"West | ",
				wideRow.join(" | "),
			],
			notes: "Confirm the lead",
		});
	});

	it("keeps PowerPoint canvas placement in the editable copy, print HTML and next PPTX", async () => {
		const photoSource =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAABWElEQVR4nAXBAYeEQBQA4H7EMAzD8Hg8HhERMXTGdca2RpIkSZIkyVprnXPup9/3RQI+BDpBn4K/ROxFchPpXWRB5LWwjSha4TpR9sIPohpFmCIJnxK/JHnJNxnfZRJkWsuskXkrbSeLXrpBlqP0k6xmGZZIgVd4U3RXHFRcq6RRaauyTuW9soMqRuUmVc7KL6paVdgiDXeNQVOtudFxq5NOp73OBp2P2k66mLVbdLlqv+lq1+GIDNQGG0Ot4c7EvUkGk44mm0w+G7uYYjVuM+Vu/GGq04QrAmgBO6AeeIB4hGSCdIZsgXwFu0GxgzugPMFfUD0gPCOEHnFAGpEnjGdMFkxXzDbMd7QHFie6C8sH+idWLwzviGAknIhm4oXilZKN0p2yg/KT7EXFg9yTyhf5N1XfFH4ihplxYVqZN453Tg5OT84uzh9sn1y82L25/Gb/w9Uvh79/hF1o6fRfAV4AAAAASUVORK5CYII=";
		const item = (
			id: string,
			type: OsPresentationElement["type"],
			x: number,
			y: number,
			width: number,
			height: number,
			extra: Partial<OsPresentationElement> = {},
		): OsPresentationElement => ({
			id,
			type,
			x,
			y,
			width,
			height,
			style: {},
			...extra,
		});
		const chart = {
			type: "column" as const,
			title: "Orders",
			xAxisTitle: "",
			yAxisTitle: "",
			legend: false,
			smooth: false,
			showValues: true,
			categories: ["East", "West"],
			series: [{ name: "Orders", values: [12, 9] }],
		};
		const slides = [
			[
				item("left", "text", 80, 160, 450, 150, {
					text: "Before **launch**",
					style: { fontSize: 24 },
				}),
				item("right", "text", 650, 160, 450, 150, {
					text: "After launch",
					style: { textAlign: "right" },
				}),
				item("hidden", "text", 81, 160, 150, 40, { text: "Hidden draft" }),
			],
			[
				item("red", "shape", 100, 240, 200, 100, {
					text: "Plan",
					style: {
						background: "#bb4422",
						borderRadius: 16,
						borderColor: "#001122",
						borderWidth: 3,
					},
				}),
				item("green", "shape", 500, 240, 200, 100, {
					text: "Build",
					style: { background: "#227755" },
				}),
				item("blue", "shape", 900, 240, 200, 100, {
					text: "Ship",
					props: { kind: "ellipse" },
					style: { background: "#2255aa" },
				}),
				item("first-arrow", "arrow", 300, 290, 200, 1, {
					props: {
						from: { x: 300, y: 290 },
						to: { x: 500, y: 290 },
						fromAttachment: { shapeId: "red", side: "right" },
						toAttachment: { shapeId: "green", side: "left" },
					},
				}),
				item("second-arrow", "arrow", 700, 290, 200, 1, {
					props: {
						from: { x: 700, y: 290 },
						to: { x: 900, y: 290 },
						toAttachment: { shapeId: "blue", side: "left" },
					},
				}),
			],
			[
				item("over", "text", 210, 100, 700, 100, {
					text: "Caption over photo",
					style: { color: "#ffffff" },
				}),
				item("photo", "image", 0, 0, 1200, 675, {
					src: photoSource,
					text: "Full slide photo",
					style: { fit: "cover" },
				}),
			],
			[
				item("chart", "chart", 80, 140, 650, 410, { props: { chart } }),
				item("note", "text", 790, 160, 300, 100, {
					text: "Note beside the chart",
				}),
			],
			[
				item("bullets", "bullet", 80, 120, 900, 450, {
					text: "Parent\n\tChild\n\t\tGrandchild",
				}),
			],
		];
		const source = normalizeOsOutputInput({
			kind: "presentation",
			slides: [],
			deck: {
				activeSlideId: "slide-1",
				theme: { accent: "#bb4422" },
				slides: slides.map((elements, index) => ({
					id: `slide-${index + 1}`,
					name: `Slide ${index + 1}`,
					elements,
				})),
			},
		});
		const parts = unzipSync(
			await buildOsOutputOfficeExport("pptx", source, "Layouts"),
		);
		const update = (path: string, change: (xml: string) => string) => {
			parts[path] = strToU8(change(strFromU8(parts[path]!)));
		};
		update("ppt/slides/slide1.xml", (xml) =>
			xml
				.replace('name="text 4"', 'name="text 4" hidden="1"')
				.replace(
					/<p:sp>(?:(?!<p:sp>).)*?<\/p:sp>/,
					(shape) =>
						`<p:grpSp><p:nvGrpSpPr/><p:grpSpPr><a:xfrm><a:off x="406400" y="812800"/><a:ext cx="5080000" cy="2540000"/><a:chOff x="0" y="0"/><a:chExt cx="10160000" cy="5080000"/></a:xfrm></p:grpSpPr>${shape}</p:grpSp>`,
				),
		);
		update("ppt/slides/slide2.xml", (xml) =>
			xml.replace(
				/<a:srgbClr val="BB4422"\/>/i,
				'<a:schemeClr val="accent1"/>',
			),
		);
		const bytes = zipSync(parts);
		const plain = await readOfficeFile(bytes, "pptx");
		expect(plain).toMatchObject({
			slides: [
				{ text: ["Before launch", "After launch"] },
				{ text: ["Plan", "Build", "Ship"] },
				{ text: ["Caption over photo"] },
				{ text: ["Note beside the chart"] },
				{ text: ["Parent", "Child", "Grandchild"] },
			],
		});
		const read = await readOfficeFile(bytes, "pptx", { forEditableCopy: true });
		const copy = normalizeOsOutputInput(editableCopyContent(read));
		if (copy.kind !== "presentation" || !copy.deck)
			throw new Error("Expected a deck");
		const [columns, flow, photo, data, list] = copy.deck.slides;
		expect(columns?.elements).toMatchObject([
			{
				type: "text",
				x: 80,
				y: 160,
				width: 225,
				text: "Before **launch**",
				style: { fontSize: 12 },
			},
			{
				type: "text",
				x: 650,
				y: 160,
				width: 450,
				text: "After launch",
				style: { textAlign: "right" },
			},
		]);
		expect(flow?.elements).toMatchObject([
			{
				type: "shape",
				style: {
					background: "#bb4422",
					borderColor: "#001122",
					borderWidth: 3,
					borderRadius: 16,
				},
			},
			{ type: "shape", style: { background: "#227755" } },
			{ type: "shape", props: { kind: "ellipse" } },
			{
				type: "arrow",
				props: {
					from: { x: 300, y: 290 },
					to: { x: 500, y: 290 },
					toAttachment: { shapeId: "shape-2", side: "left" },
				},
			},
			{
				type: "arrow",
				props: { toAttachment: { shapeId: "shape-3", side: "left" } },
			},
		]);
		expect(photo?.elements.map(({ type }) => type)).toEqual(["image", "text"]);
		expect(photo?.elements[0]).toMatchObject({
			x: 0,
			y: 0,
			width: 1200,
			height: 675,
		});
		expect(data?.elements).toMatchObject([
			{ type: "chart", x: 80, width: 650, props: { chart } },
			{ type: "text", x: 790 },
		]);
		expect(list?.elements[0]).toMatchObject({
			type: "bullet",
			text: "Parent\n\tChild\n\t\tGrandchild",
		});

		const render = renderOsOutputHtml(
			{ kind: "presentation", title: "Layouts" },
			{ content: copy, revision: 1, createdAt: "today" },
		);
		expect(render).toContain("left:650px;top:160px;width:450px");
		expect(render).toContain(
			'<div>Before <strong style="font-weight:700">launch</strong></div>',
		);
		expect(render).toContain("margin-left:48px");
		expect(render.indexOf('alt="Full slide photo"')).toBeLessThan(
			render.indexOf("Caption over photo"),
		);
		expect(render).toContain("Note beside the chart");
		expect(render).not.toContain("Hidden draft");

		const exported = unzipSync(
			await buildOsOutputOfficeExport("pptx", copy, "Layouts"),
		);
		const pptxSlide = (number: number) =>
			strFromU8(exported[`ppt/slides/slide${number}.xml`]!);
		expect(pptxSlide(2)).toContain('<a:stCxn id="2" idx="3"/>');
		expect(pptxSlide(2)).toContain('prst="roundRect"');
		expect(pptxSlide(3).indexOf("<p:pic>")).toBeLessThan(
			pptxSlide(3).indexOf("Caption over photo"),
		);
		expect(pptxSlide(4)).toContain("<c:chart");
		expect(pptxSlide(5)).toContain('lvl="2"');
		expect(await readOfficeFile(zipSync(exported), "pptx")).toMatchObject({
			kind: "slides",
			slides: (plain.kind === "slides" ? plain.slides : []).map(({ text }) => ({
				text,
			})),
		});

		update("ppt/slides/slide1.xml", (xml) =>
			xml.replaceAll(/<a:xfrm\b[^>]*>.*?<\/a:xfrm>/g, ""),
		);
		const fallback = await readOfficeFile(zipSync(parts), "pptx", {
			forEditableCopy: true,
		});
		expect(fallback.copyLosses).toMatchObject({ slideLayouts: 1 });
		expect(editableCopyContent(fallback)).toMatchObject({
			deck: {
				slides: expect.arrayContaining([
					expect.objectContaining({
						layout: "title-content",
						elements: [
							expect.objectContaining({ type: "title" }),
							expect.objectContaining({
								type: "bullet",
								text: "Before launch\nAfter launch",
							}),
						],
					}),
				]),
			},
		});
	});

	it("keeps distinct text box and picture links through a PowerPoint copy and reports unsupported features", async () => {
		const web = "https://example.test/?a=1&b=2";
		const mail = "mailto:crew@example.test";
		const details = "https://extra.example.test";
		const inline = `[Route](${web}) and [Details](${details}). Unsafe file`;
		const geometry = { x: 100, y: 160, width: 250, height: 60 };
		const insert = {
			op: "insert",
			index: 0,
			slide: {
				title: "Trip",
				canvas: {
					elements: [
						{
							...geometry,
							id: "route",
							type: "text",
							text: "Route",
							link: web,
						},
						{
							...geometry,
							y: 260,
							id: "photo",
							type: "image",
							src: PNG,
							link: mail,
						},
						{
							...geometry,
							y: 350,
							id: "contact",
							type: "text",
							text: "Contact",
							link: mail,
						},
					],
				},
			},
		};
		expect(
			OsPresentationPatchOpSchema.safeParse({
				...insert,
				slide: {
					title: "Invalid",
					canvas: {
						elements: [
							{
								...insert.slide.canvas.elements[0],
								link: "javascript:alert(1)",
							},
						],
					},
				},
			}).success,
		).toBe(false);
		const { content } = applyPresentationPatch(
			normalizeOsOutputInput({ kind: "presentation", slides: [] }),
			[OsPresentationPatchOpSchema.parse(insert)],
		);
		const parts = unzipSync(
			await buildOsOutputOfficeExport("pptx", content, "Trip"),
		);
		const slidePart = "ppt/slides/slide1.xml";
		const relsPart = "ppt/slides/_rels/slide1.xml.rels";
		const source = strFromU8(parts[slidePart]!);
		const runLink = source.match(/<a:hlinkClick r:id="link\d+"\/>/)?.[0];
		expect(runLink).toBeDefined();
		const slideXml = source
			.replace(runLink!, "")
			.replace("</a:rPr><a:t>Route", `${runLink}</a:rPr><a:t>Route`)
			.replace(
				"<a:t>Route</a:t></a:r>",
				'<a:t>Route</a:t></a:r><a:r><a:t xml:space="preserve"> and </a:t></a:r><a:r><a:rPr><a:hlinkClick r:id="extra"/></a:rPr><a:t>Details</a:t></a:r><a:r><a:rPr><a:hlinkClick r:id="unsafe"/></a:rPr><a:t xml:space="preserve">. Unsafe</a:t></a:r><a:r><a:rPr><a:hlinkClick r:id="file"/></a:rPr><a:t xml:space="preserve"> file</a:t></a:r>',
			)
			.replace(
				"</p:spTree>",
				'<p:graphicFrame><p:xfrm><a:off x="4064000" y="4064000"/><a:ext cx="3048000" cy="1016000"/></p:xfrm><a:graphic><a:graphicData><dgm:relIds r:dm="data"/></a:graphicData></a:graphic></p:graphicFrame><p:pic><p:nvPicPr><p:nvPr><a:videoFile r:link="video"/></p:nvPr></p:nvPicPr></p:pic><p:pic><p:nvPicPr><p:nvPr><a:audioFile r:link="audio"/></p:nvPr></p:nvPicPr></p:pic></p:spTree>',
			);
		const relsXml = strFromU8(parts[relsPart]!).replace(
			"</Relationships>",
			[
				["extra", details],
				["unsafe", "javascript:alert(1)"],
				["file", "file:///example.txt"],
			]
				.map(
					([id, target]) =>
						`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${target}" TargetMode="External"/>`,
				)
				.join("") +
				'<Relationship Id="data" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/data1.xml"/></Relationships>',
		);
		const input = zipSync({
			...parts,
			[slidePart]: strToU8(slideXml),
			[relsPart]: strToU8(relsXml),
			"ppt/diagrams/data1.xml": strToU8(
				'<dgm:dataModel><dgm:ptLst><dgm:pt><dgm:t><a:p><a:r><a:t>SmartArt label</a:t></a:r></a:p></dgm:t></dgm:pt><dgm:pt type="pres"><dgm:t><a:p><a:r><a:t>Layout duplicate</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>',
			),
			"ppt/comments/comment1.xml": strToU8("<p:cmLst><p:cm/></p:cmLst>"),
			"ppt/comments/modernComment_abc.xml": strToU8(
				"<p188:cmLst><p188:cm/><p188:cm/></p188:cmLst>",
			),
		});
		const read = await readOfficeFile(input, "pptx", { forEditableCopy: true });
		expect(read).toMatchObject({
			copyLosses: {
				links: 2,
				comments: 3,
				smartArtDrawings: 1,
				videos: 1,
				sounds: 1,
			},
			slides: [
				{
					text: ["SmartArt label"],
					linkedText: [{ text: inline }, { text: "Contact", link: mail }],
					pictures: [{ link: mail }],
					elements: expect.arrayContaining([
						expect.objectContaining({
							type: "text",
							x: 100,
							y: 160,
							text: inline,
						}),
						expect.objectContaining({
							type: "image",
							x: 195,
							y: 260,
							link: mail,
						}),
						expect.objectContaining({ text: "SmartArt label", x: 400, y: 400 }),
					]),
				},
			],
		});
		const copy = normalizeOsOutputInput(editableCopyContent(read));
		const html = renderOsOutputHtml(
			{ title: "Trip", kind: "presentation" },
			{ revision: 1, createdAt: "2026-01-01T00:00:00Z", content: copy },
		);
		expect(html).toContain('<a href="https://example.test/?a=1&amp;b=2"');
		expect(html).toMatch(
			/<a href="https:\/\/example\.test\/[^"]+"[^>]*>Route<\/a> and <a href="https:\/\/extra\.example\.test"[^>]*>Details<\/a>\. Unsafe file/,
		);
		expect(html).toContain(`<a href="${mail}"`);
		const exported = await buildOsOutputOfficeExport("pptx", copy, "Trip");
		expect(
			await readOfficeFile(exported, "pptx", { forEditableCopy: true }),
		).toMatchObject({
			copyLosses: { links: 0 },
			slides: [
				{
					linkedText: [{ text: inline }, { text: "Contact", link: mail }],
					pictures: [{ link: mail }],
				},
			],
		});
	});

	it("writes explicit light and dark PowerPoint backgrounds and readable text on each slide", async () => {
		const presentation = normalizeOsOutputInput({
			kind: "presentation",
			slides: [
				{ title: "Light slide", bullets: ["Dark text"] },
				{ title: "Dark slide", bullets: ["Light text"] },
			],
		});
		if (presentation.kind !== "presentation" || !presentation.deck)
			throw new Error("Expected a slide deck");
		const colors = [
			{ background: "CDEBE4", text: "000000" },
			{ background: "182230", text: "FFFFFF" },
		];
		for (const [index, slide] of presentation.deck.slides.entries()) {
			const color = colors[index]!;
			slide.background = `#${color.background.toLowerCase()}`;
			for (const element of slide.elements)
				element.style.color = `#${color.text}`;
		}
		const pptx = await buildOsOutputOfficeExport("pptx", presentation, "Fills");
		const parts = unzipSync(pptx);
		for (const [index, color] of colors.entries()) {
			const xml = new TextDecoder().decode(
				parts[`ppt/slides/slide${index + 1}.xml`],
			);
			expect(
				xml.match(
					new RegExp(
						`<a:rPr[^>]+><a:solidFill><a:srgbClr val="${color.text}"/>`,
						"g",
					),
				),
			).toHaveLength(2);
		}
		expect(await readOfficeFile(pptx, "pptx")).toMatchObject({
			slides: [{ background: "#cdebe4" }, { background: "#182230" }],
		});
	});

	it("exports a native PowerPoint table and a matching grid for PDF", async () => {
		const presentation = normalizeOsOutputInput({
			kind: "presentation",
			slides: [{ title: "Expenses", bullets: [] }],
		});
		if (presentation.kind !== "presentation" || !presentation.deck)
			throw new Error("Expected a slide deck");
		const rows = [
			["Category", "Total"],
			["Travel & meals", "42"],
			["Other", ""],
		];
		presentation.deck.slides[0]!.elements.push({
			id: "comparison",
			type: "table",
			x: 72,
			y: 176,
			width: 400,
			height: 108,
			style: {},
			props: { rows },
		});
		const pptx = await buildOsOutputOfficeExport(
			"pptx",
			presentation,
			"Expenses",
		);
		const parts = unzipSync(pptx);
		const graphicData = readPart(parts, "ppt/slides/slide1.xml")["p:sld"][
			"p:cSld"
		]["p:spTree"]["p:graphicFrame"]["a:graphic"]["a:graphicData"];
		expect(graphicData["@uri"]).toBe(
			"http://schemas.openxmlformats.org/drawingml/2006/table",
		);
		const table = graphicData["a:tbl"];
		expect(table["a:tblGrid"]["a:gridCol"]).toHaveLength(2);
		const cellRuns = table["a:tr"].map((row: XmlNode) =>
			row["a:tc"].map((cell: XmlNode) => cell["a:txBody"]["a:p"]["a:r"]),
		);
		expect(
			cellRuns.map((row: XmlNode[]) => row.map((run) => run["a:t"])),
		).toEqual(rows);
		for (const run of cellRuns.flat()) {
			expect(run["a:rPr"]["a:solidFill"]["a:srgbClr"]["@val"]).toBe("171717");
		}
		const html = renderOsOutputHtml(
			{ kind: "presentation", title: "Expenses" },
			{
				content: presentation,
				revision: 1,
				createdAt: "2026-01-01",
			},
		);
		expect(html.match(/role="row"/g)).toHaveLength(3);
		expect(html.match(/role="cell"/g)).toHaveLength(6);
		expect(html).toContain("Travel &amp; meals");
	});

	it("keeps a styled Word heading and table through an editor save and export", async () => {
		const source = zipSync({
			"word/document.xml": strToU8(
				'<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:after="0"/></w:pPr><w:r><w:t>Menu</w:t></w:r></w:p>' +
					'<w:tbl><w:tblGrid><w:gridCol w:w="1500"/><w:gridCol w:w="2250"/></w:tblGrid><w:tr>' +
					'<w:tc><w:tcPr><w:shd w:val="clear" w:fill="BBEEFF"/></w:tcPr><w:p><w:r><w:t>Tea</w:t></w:r></w:p></w:tc>' +
					"<w:tc><w:p><w:r><w:t>4</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>",
			),
			"word/styles.xml": strToU8(
				'<w:styles><w:style w:type="paragraph" w:styleId="Heading1"><w:basedOn w:val="MenuBase"/></w:style>' +
					'<w:style w:type="paragraph" w:styleId="MenuBase"><w:pPr><w:spacing w:before="300"/></w:pPr><w:rPr><w:sz w:val="48"/><w:color w:val="147258"/></w:rPr></w:style></w:styles>',
			),
		});
		const content = normalizeOsOutputInput(
			editableCopyContent(
				await readOfficeFile(source, "docx", {
					forEditableCopy: true,
				}),
			),
		);
		if (content.kind !== "document") throw new Error("Expected a Word copy");
		const heading = content.richText.content[0]!;
		expect(heading.attrs).toMatchObject({ beforeTwips: 300, afterTwips: 0 });
		heading.content![0]!.text = "Spring menu";
		const saved = savedText(
			documentSchema().nodeFromJSON(content.richText),
			content,
		);
		const edited = { ...content, ...saved };
		const word = await buildOsOutputOfficeExport("docx", edited, "Menu");
		const xml = strFromU8(unzipSync(word)["word/document.xml"]!);
		expect(xml).toContain('<w:spacing w:before="300" w:after="0"/>');
		expect(xml).toContain('<w:color w:val="147258"/>');
		expect(xml).toContain('<w:sz w:val="48"/>');
		expect(xml).toContain(
			'<w:tblGrid><w:gridCol w:w="1500"/><w:gridCol w:w="2250"/></w:tblGrid>',
		);
		expect(xml).toContain('<w:shd w:val="clear" w:fill="BBEEFF"/>');
		expect(xml).toContain("Spring menu");
	});

	it("round-trips explicit PowerPoint table cell formatting when the cell is edited", async () => {
		const original = normalizeOsOutputInput({
			kind: "presentation",
			slides: [{ title: "Cafe stock", bullets: [] }],
		});
		if (original.kind !== "presentation" || !original.deck)
			throw new Error("Expected a slide deck");
		const style = {
			fontFamily: "Georgia",
			fontSize: 24,
			background: "#BBEEFF",
			color: "#147258",
			borderRight: "#334455",
		};
		original.deck.slides[0]!.elements.push({
			id: "stock",
			type: "table",
			x: 72,
			y: 176,
			width: 400,
			height: 108,
			style: {},
			props: { rows: [["Tea", "4"]], tableCellStyles: [[style, null]] },
		});
		const file = await buildOsOutputOfficeExport(
			"pptx",
			original,
			"Cafe stock",
		);
		const parts = unzipSync(file);
		parts["ppt/comments/comment1.xml"] = strToU8(
			'<p:cmLst><p:cm authorId="0" idx="1"><p:text>Check the tea count</p:text></p:cm></p:cmLst>',
		);
		const source = await readOfficeFile(zipSync(parts), "pptx", {
			forEditableCopy: true,
		});
		expect(source.copyLosses?.comments).toBe(1);
		const copied = normalizeOsOutputInput(editableCopyContent(source));
		if (copied.kind !== "presentation" || !copied.deck)
			throw new Error("Expected a PowerPoint copy");
		const table = copied.deck.slides[0]!.elements.find(
			(shape) => shape.type === "table",
		)!;
		expect(table.props?.tableCellStyles?.[0]?.[0]).toMatchObject(style);
		table.props!.rows![0]![0] = "Green tea";
		const downloaded = strFromU8(
			unzipSync(await buildOsOutputOfficeExport("pptx", copied, "Cafe stock"))[
				"ppt/slides/slide1.xml"
			]!,
		);
		expect(downloaded).toContain("Green tea");
		expect(downloaded).toContain('typeface="Georgia"');
		expect(downloaded).toContain('sz="1920"');
		expect(downloaded).toContain('val="BBEEFF"');
		expect(downloaded).toContain('val="147258"');
		expect(downloaded).toMatch(
			/<a:lnR w="\d+"><a:solidFill><a:srgbClr val="334455"><\/a:srgbClr>/,
		);
	});

	it("reopens an edited Word copy with its own headings and no filename heading", async () => {
		const copy = normalizeOsOutputInput({
			kind: "document",
			includeTitleInWordExport: false,
			blocks: [
				{ type: "heading", level: 1, text: "Meeting notes" },
				{ type: "table", headers: ["Topic"], rows: [["Budget"]] },
				{ type: "heading", level: 2, text: "Next steps" },
			],
		});
		if (copy.kind !== "document") throw new Error("Expected a document copy");
		const edited = applyDocumentBlockPatch(copy, [
			{
				op: "insert",
				index: 3,
				block: { type: "paragraph", text: "Reviewed" },
			},
		]);
		const word = await buildOsOutputOfficeExport("docx", edited, "Original");

		expect(await readOfficeFile(word, "docx")).toMatchObject({
			blocks: [
				{ type: "heading", level: 1, text: "Meeting notes" },
				{ type: "table", rows: [["Topic"], ["Budget"]] },
				{ type: "heading", level: 2, text: "Next steps" },
				{ type: "paragraph", text: "Reviewed" },
			],
		});
	});

	it("connects rich text and embedded images to their Word package parts", async () => {
		const href = "https://example.com/books?a=1&b=2";
		const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
		const file = await buildOsOutputOfficeExport(
			"docx",
			{
				kind: "document",
				blocks: [],
				richText: {
					type: "doc",
					content: [
						{
							type: "paragraph",
							content: [
								{
									type: "text",
									text: "Books",
									marks: [{ type: "bold" }, { type: "link", attrs: { href } }],
								},
							],
						},
						{
							type: "image",
							attrs: { src: `data:image/gif;base64,${gif}` },
						},
					],
				},
			},
			"Library",
		);

		const parts = unzipSync(file);
		expectPackageTargetsExist(parts);
		const [, paragraph, image] = readPart(parts, "word/document.xml")[
			"w:document"
		]["w:body"]["w:p"];
		const link = paragraph["w:hyperlink"];
		const run = link["w:r"];
		expect(run["w:rPr"]).toHaveProperty("w:b");
		expect(run["w:t"]["#text"]).toBe("Books");

		const { Relationship: relationships } = readPart(
			parts,
			"word/_rels/document.xml.rels",
		).Relationships;
		expect(relationships).toContainEqual(
			expect.objectContaining({
				"@Id": link["@r:id"],
				"@Target": href,
				"@TargetMode": "External",
			}),
		);
		const drawing = image["w:r"]["w:drawing"]["wp:inline"];
		const picture = drawing["a:graphic"]["a:graphicData"]["pic:pic"];
		const imageId = picture["pic:blipFill"]["a:blip"]["@r:embed"];
		const imageRelationship = relationships.find(
			(relationship: XmlNode) => relationship["@Id"] === imageId,
		);
		const media = parts[`word/${imageRelationship?.["@Target"]}`];
		expect(media).toEqual(Uint8Array.from(atob(gif), (c) => c.charCodeAt(0)));
	});

	it("reports unsupported images instead of exporting a successful-looking incomplete document", async () => {
		await expect(
			buildOsOutputOfficeExport(
				"docx",
				{
					kind: "document",
					blocks: [],
					richText: {
						type: "doc",
						content: [
							{ type: "image", attrs: { src: "data:image/webp;base64,AAAA" } },
						],
					},
				},
				"Books",
			),
		).rejects.toThrow("Reinsert this image");
	});
});

it("keeps color rules through Excel and reads the ones Excel writes", async () => {
	const workbook = workbookFromProjection({
		kind: "sheet",
		columns: ["Balance", "Status", "Due"],
		rows: [
			[-5, 'Say "late"?', "2020-01-01"],
			[null, "ok", "2999-01-01"],
			[1, "ok", "2999-01-01"],
			[1, "ok", "2022-01-01"],
		],
	});
	const red = { textColor: "#9c0006", fillColor: "#ffc7ce" };
	const rules = [
		{ range: "A1:A9", when: "lessThan", value: "0", ...red },
		{ range: "A1:A9", when: "between", value: "1", value2: "2.5", bold: true },
		{ range: "B1:B9", when: "contains", value: '"late"?', ...red },
		{ range: "B1:B9", when: "equal", value: "A1", ...red },
		{ range: "B1:B9", when: "notEqual", value: "ok", bold: true },
		{ range: "B1:B9", when: "empty", ...red },
		{ range: "C1:C9", when: "beforeToday", ...red },
		{ range: "A1:A9", when: "repeated", fillColor: "#ffeb9c" },
		{
			range: "B1:B9",
			when: "repeated",
			compareColumn: 2,
			fillColor: "#c6efce",
		},
	] as const;
	const sheet = workbook.sheets[0]!;
	sheet.colorRules = rules.map((rule, index) => ({ id: `r${index}`, ...rule }));
	const content = projectWorkbook(workbook);
	const html = renderOsOutputHtml(
		{ title: "Rules" } as never,
		{ content } as never,
	);
	expect(html.match(/background:#ffc7ce/g)).toHaveLength(4);
	expect(html.match(/background:#ffeb9c/g)).toHaveLength(2);
	expect(html.match(/background:#c6efce/g)).toHaveLength(2);

	const bytes = await buildOsOutputOfficeExport("xlsx", content, "Rules");
	const read = async (file: Uint8Array) => {
		const copy = editableCopyContent(await readOfficeFile(file, "xlsx"));
		return (copy as typeof content).workbook!.sheets[0]!.colorRules?.map(
			({ id: _id, ...rule }) => rule,
		);
	};
	// The file spends its first row on the column names.
	expect(await read(bytes)).toEqual(
		rules.map((rule) => ({
			...rule,
			range: rule.range.replace("1:", "2:").replace("9", "10"),
		})),
	);

	const parts = unzipSync(bytes);
	const path = "xl/worksheets/sheet1.xml";
	const xml = strFromU8(parts[path]!);
	expect(xml).toContain('sqref="B2:B10"');
	expect(xml).toContain(
		"AND(B2&lt;&gt;&quot;&quot;,$C2&lt;&gt;&quot;&quot;,SUMPRODUCT(IFERROR(($B$2:$B$10&lt;&gt;&quot;&quot;)*($B$2:$B$10=B2)*($C$2:$C$10&lt;&gt;&quot;&quot;)*($C$2:$C$10=$C2),0))&gt;1)",
	);
	parts[path] = strToU8(
		xml.replace(
			/<conditionalFormatting.*<\/conditionalFormatting>/s,
			'<conditionalFormatting sqref="A2:A1048576 C3"><cfRule type="cellIs" dxfId="0" priority="2" operator="lessThan"><formula>-1.5</formula></cfRule>' +
				'<cfRule type="containsText" dxfId="0" priority="1" operator="containsText" text="x"><formula>NOT(ISERROR(SEARCH("x",A2)))</formula></cfRule>' +
				'<cfRule type="dataBar" priority="3"><dataBar/></cfRule><cfRule type="expression" dxfId="0" priority="4"><formula>A2&gt;$B$1</formula></cfRule></conditionalFormatting>',
		),
	);
	const edited = zipSync(parts);
	expect(await read(edited)).toEqual([
		{ range: "A2:A50000", when: "contains", value: "x", ...red },
		{ range: "C3:C3", when: "contains", value: "x", ...red },
		{ range: "A2:A50000", when: "lessThan", value: "-1.5", ...red },
		{ range: "C3:C3", when: "lessThan", value: "-1.5", ...red },
	]);
	expect(
		(await readOfficeFile(edited, "xlsx", { forEditableCopy: true })).copyLosses
			?.conditionalFormats,
	).toBe(2);
});
