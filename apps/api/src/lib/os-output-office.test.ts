import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { XMLParser } from "fast-xml-parser";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vite-plus/test";
import { buildOsOutputOfficeExport } from "./os-output-office";

const parser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: "@",
	// Office parts are full of single-child sequences; keeping them as arrays
	// makes the assertions independent of how many rows a fixture happens to
	// have.
	isArray: (name) =>
		[
			"row",
			"c",
			"sheet",
			"font",
			"fill",
			"xf",
			"Relationship",
			"Override",
			"w:p",
			"w:r",
			"w:t",
			"p:sp",
			"a:p",
			"a:r",
			"p:sldId",
		].includes(name),
	parseTagValue: false,
	trimValues: false,
});

/**
 * One parsed OOXML part. The shape is the file's, not ours, so the tests
 * navigate it positionally the way a reader does.
 */
// biome-ignore lint/suspicious/noExplicitAny: parsed OOXML is free-form XML.
type XmlNode = Record<string, any>;

/**
 * The text of an XML node. A `<t xml:space="preserve">` element parses as an
 * object rather than a string, so both shapes have to be read the same way.
 */
function textOf(node: unknown): string {
	if (typeof node === "string") return node;
	if (node && typeof node === "object" && "#text" in node) {
		return String((node as { "#text": unknown })["#text"]);
	}
	return "";
}

/** Unzip an export and parse one part. */
function readPart(file: Uint8Array, path: string): XmlNode {
	const parts = unzipSync(file);
	const part = parts[path];
	if (!part) {
		throw new Error(
			`${path} missing from the package; it holds ${Object.keys(parts).sort().join(", ")}`,
		);
	}
	return parser.parse(new TextDecoder().decode(part));
}

function partNames(file: Uint8Array): string[] {
	return Object.keys(unzipSync(file)).sort();
}

/** Every part an OPC package declares a content type for must exist. */
function expectDeclaredPartsExist(file: Uint8Array): void {
	const names = new Set(partNames(file));
	const types = readPart(file, "[Content_Types].xml");
	for (const override of types.Types.Override as Array<{
		"@PartName": string;
	}>) {
		expect(names).toContain(override["@PartName"].replace(/^\//, ""));
	}
}

/** Every relationship target must resolve to a part in the package. */
function expectRelationshipsResolve(file: Uint8Array): void {
	const parts = unzipSync(file);
	const names = new Set(Object.keys(parts));
	for (const relPath of Object.keys(parts).filter((name) =>
		name.endsWith(".rels"),
	)) {
		const base = relPath.replace(/_rels\/[^/]+$/, "");
		const parsed = readPart(file, relPath);
		for (const relationship of parsed.Relationships.Relationship as Array<{
			"@Target": string;
			"@TargetMode"?: string;
		}>) {
			if (relationship["@TargetMode"] === "External") continue;
			const target = new URL(
				relationship["@Target"],
				`file:///${base}`,
			).pathname.replace(/^\//, "");
			expect(names).toContain(target);
		}
	}
}

describe("xlsx export", () => {
	const workbookContent: OsOutputContent = {
		kind: "sheet",
		columns: ["Deal", "Amount"],
		rows: [
			["Acme", 1200],
			["Globex", 800],
			["Total", 2000],
		],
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
							{
								input: "1200",
								value: 1200,
								format: { fillColor: "00ff00", textColor: "#A1b" },
							},
						],
						[
							{ input: "Globex", value: "Globex" },
							{ input: "800", value: 800 },
						],
						[
							{ input: "Total", value: "Total", format: { bold: true } },
							{
								// Grid coordinates: row 1 is the first data row.
								input: "=SUM(B1:B2)",
								value: 2000,
								format: { numberFormat: "currency" },
							},
						],
					],
					frozenRows: 0,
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
					frozenRows: 0,
					frozenColumns: 0,
				},
			],
		},
	};

	it("preserves shorthand hex and named colors in the styles used by cells", async () => {
		const file = await buildOsOutputOfficeExport(
			"xlsx",
			workbookContent,
			"Pipeline",
		);
		const sheet = readPart(file, "xl/worksheets/sheet1.xml").worksheet;
		const styles = readPart(file, "xl/styles.xml").styleSheet;
		const [deal, amount] = sheet.sheetData.row[1].c;
		const dealStyle = styles.cellXfs.xf[Number(deal["@s"])];
		const amountStyle = styles.cellXfs.xf[Number(amount["@s"])];

		expect(
			styles.fills.fill[Number(dealStyle["@fillId"])].patternFill,
		).toMatchObject({
			"@patternType": "solid",
			fgColor: { "@rgb": "FFFF0000" },
		});
		expect(styles.fonts.font[Number(dealStyle["@fontId"])].color["@rgb"]).toBe(
			"FF000080",
		);
		expect(
			styles.fills.fill[Number(amountStyle["@fillId"])].patternFill.fgColor[
				"@rgb"
			],
		).toBe("FF00FF00");
		expect(
			styles.fonts.font[Number(amountStyle["@fontId"])].color["@rgb"],
		).toBe("FFAA11BB");
	});

	it("carries cells, formulas, types and every sheet into a readable workbook", async () => {
		const file = await buildOsOutputOfficeExport(
			"xlsx",
			workbookContent,
			"Pipeline",
		);
		expect(partNames(file)).toEqual([
			"[Content_Types].xml",
			"_rels/.rels",
			"xl/_rels/workbook.xml.rels",
			"xl/styles.xml",
			"xl/workbook.xml",
			"xl/worksheets/sheet1.xml",
			"xl/worksheets/sheet2.xml",
		]);
		expectDeclaredPartsExist(file);
		expectRelationshipsResolve(file);

		// Both sheets survive, under the author's names.
		const workbook = readPart(file, "xl/workbook.xml");
		expect(
			(workbook.workbook.sheets.sheet as Array<{ "@name": string }>).map(
				(sheet) => sheet["@name"],
			),
		).toEqual(["Pipeline", "Notes"]);

		const sheet = readPart(file, "xl/worksheets/sheet1.xml");
		const rows = sheet.worksheet.sheetData.row as Array<{
			"@r": string;
			c: Array<Record<string, unknown>>;
		}>;
		// Row 1 is the header the column labels produced.
		expect(rows[0]!.c.map((cell) => textOf(cell.is.t))).toEqual([
			"Deal",
			"Amount",
		]);

		// A number stays a number, not text: no `t` attribute and a raw `<v>`.
		const amount = rows[1]!.c[1]!;
		expect(amount["@t"]).toBeUndefined();
		expect(amount.v).toBe("1200");

		// A string is an inline string, so no shared-strings table is needed.
		expect(rows[1]!.c[0]!["@t"]).toBe("inlineStr");
		expect(textOf(rows[1]!.c[0]!.is.t)).toBe("Acme");

		// The formula survives AS a formula, with its cached value beside it,
		// and its references move down past the header row so B1 still
		// means Acme's amount.
		const total = rows[3]!.c[1]!;
		expect(total.f).toBe("SUM(B2:B3)");
		expect(total.v).toBe("2000");

		// Frozen columns become a real frozen pane, offset for the header row.
		const pane = sheet.worksheet.sheetViews.sheetView.pane;
		expect(pane["@xSplit"]).toBe("1");
		expect(pane["@ySplit"]).toBe("1");
		expect(pane["@state"]).toBe("frozen");

		// Column widths carry over from the workbook model.
		const cols = sheet.worksheet.cols.col as Array<{ "@width": string }>;
		expect(Number(cols[0]!["@width"])).toBeCloseTo(30, 1);

		const second = readPart(file, "xl/worksheets/sheet2.xml");
		expect(textOf(second.worksheet.sheetData.row[1]!.c[0]!.is.t)).toBe(
			"Renewal risk",
		);
		// Cross-sheet and absolute references shift too; string literals and
		// function names such as LOG10 do not.
		expect(second.worksheet.sheetData.row[1]!.c[1]!.f).toBe(
			'IF(Pipeline!$B$2>1000,"A1 big",LOG10(Pipeline!B2:B3))',
		);
	});

	it("escapes text that would otherwise break the XML part", async () => {
		const file = await buildOsOutputOfficeExport(
			"xlsx",
			{
				kind: "sheet",
				columns: ["Note"],
				rows: [['Ship "<Tedix> & co"']],
			},
			"Escapes",
		);
		const sheet = readPart(file, "xl/worksheets/sheet1.xml");
		expect(textOf(sheet.worksheet.sheetData.row[1]!.c[0]!.is.t)).toBe(
			'Ship "<Tedix> & co"',
		);
	});
});

describe("document rich formatting and images", () => {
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

		expectDeclaredPartsExist(file);
		expectRelationshipsResolve(file);
		const [, paragraph, image] = readPart(file, "word/document.xml")[
			"w:document"
		]["w:body"]["w:p"];
		const link = paragraph["w:hyperlink"];
		const [run] = link["w:r"];
		expect(run["w:rPr"]).toHaveProperty("w:b");
		expect(textOf(run["w:t"][0])).toBe("Books");

		const { Relationship: relationships } = readPart(
			file,
			"word/_rels/document.xml.rels",
		).Relationships;
		expect(relationships).toContainEqual(
			expect.objectContaining({
				"@Id": link["@r:id"],
				"@Target": href,
				"@TargetMode": "External",
			}),
		);
		const drawing = image["w:r"][0]["w:drawing"]["wp:inline"];
		const picture = drawing["a:graphic"]["a:graphicData"]["pic:pic"];
		const imageId = picture["pic:blipFill"]["a:blip"]["@r:embed"];
		const imageRelationship = relationships.find(
			(relationship: XmlNode) => relationship["@Id"] === imageId,
		);
		const media = unzipSync(file)[`word/${imageRelationship?.["@Target"]}`];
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
