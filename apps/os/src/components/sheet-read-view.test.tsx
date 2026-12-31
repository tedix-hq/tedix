import { OsWorkbookChartSchema } from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import {
	sheetCellKind,
	sheetCellPaint,
	SheetColumnHeading,
	WorkbookView,
} from "./sheet-read-view";

it("preserves the cell and heading helpers at the original import path", () => {
	const cell = { input: "42", value: 42 };
	expect(sheetCellKind(cell)).toBe("number");
	expect(sheetCellPaint(cell).textAlign).toBe("right");
	expect(
		renderToStaticMarkup(<SheetColumnHeading index={0} label="Amount" />),
	).toContain('aria-hidden="true">A</span>');
});

it("renders named columns and number styling in the read-only workbook", () => {
	const content = {
		kind: "sheet" as const,
		columns: ["Amount"],
		rows: [[42]],
	};
	const html = renderToStaticMarkup(
		<WorkbookView
			content={{ ...content, workbook: workbookFromProjection(content) }}
		/>,
	);
	expect(html).toContain('class="sheet-column-name">Amount</span>');
	expect(html).toMatch(
		/<td\b[^>]*data-kind="number"[^>]*text-align:right[^>]*>42<\/td>/,
	);
});

it("opens a search hit on a different tab at the matched cell", () => {
	const content = {
		kind: "sheet" as const,
		columns: ["Name"],
		rows: [["First"]],
	};
	const workbook = workbookFromProjection(content);
	const other = workbookFromProjection({
		...content,
		rows: [["Second"], ["Amber whirlpool"]],
	}).sheets[0]!;
	workbook.sheets.push({ ...other, id: "other", name: "Other" });
	const html = renderToStaticMarkup(
		<WorkbookView content={{ ...content, workbook }} cellLocation="1:1:0" />,
	);
	expect(html).toMatch(
		/<td\b[^>]*aria-current="true"[^>]*>Amber whirlpool<\/td>/,
	);
});

it("renders saved chart labels and calculated values for the selected sheet", () => {
	const content = {
		kind: "sheet" as const,
		columns: ["Region", "Revenue"],
		rows: [
			["North", 150],
			["South", 100],
			["Total", 0],
		],
	};
	const workbook = workbookFromProjection(content);
	const sheet = workbook.sheets[0]!;
	sheet.rows[2]![1] = { input: "=SUM(B1:B2)", value: 0 };
	const chart = OsWorkbookChartSchema.parse({
		id: "revenue",
		title: "Revenue <by region>",
		type: "column",
		range: "A1:B3",
		showValues: true,
	});
	sheet.charts = [chart];
	workbook.sheets.push({
		...sheet,
		id: "other",
		name: "Other",
		charts: [{ ...chart, title: "Other sheet chart" }],
	});
	const html = renderToStaticMarkup(
		<WorkbookView content={{ ...content, workbook }} />,
	);
	const svg = html.match(/<svg[^>]+role="img"[^>]+>.*?<\/svg>/)?.[0];
	expect(svg).toContain('aria-label="Revenue &lt;by region&gt;"');
	for (const [label, value] of [
		["North", 150],
		["South", 100],
		["Total", 250],
	]) {
		expect(svg).toContain(`>${label}</tspan>`);
		expect(svg).toMatch(new RegExp(`<text[^>]*>${value}</text>`));
	}
	expect(html).not.toContain("Other sheet chart");
});
