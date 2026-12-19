import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { XMLParser } from "fast-xml-parser";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vite-plus/test";
import { buildOsOutputOfficeExport } from "./os-output-office";

const parser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: "@",
	isArray: (name) => ["c", "Relationship", "Override"].includes(name),
	parseTagValue: false,
	trimValues: false,
});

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

describe("xlsx export", () => {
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
