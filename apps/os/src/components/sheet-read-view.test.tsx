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
