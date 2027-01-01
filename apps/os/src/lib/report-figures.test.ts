import { expect, test } from "vite-plus/test";
import { compareReportFigures, compareSavedFigures } from "./report-figures";

test("locates repeated saved prices across formatting and nested paragraphs, skipping code", () => {
	const price = {
		type: "paragraph",
		content: [
			{ type: "text", text: "Price: " },
			{ type: "text", text: "150.", marks: [{ type: "bold" }] },
		],
	};
	const doc = {
		type: "doc",
		content: [
			price,
			{ ...price, type: "codeBlock" },
			{ type: "blockquote", content: [price] },
		],
	};
	const { differences } = compareSavedFigures(doc, [["Price", "175"]]);
	expect(differences.map((d) => d.paragraph)).toEqual([1, 3]);
	expect(price.content[1]?.text).toBe("150.");
});

test("checks every price with a currency prefix, including the order recap", () => {
	const { checked, differences } = compareReportFigures(
		[
			{
				position: 0,
				text: "Unit price: €19.95. Unit price: €19.95. Total: €67.31.",
			},
			{ position: 42, text: "Unit price: € 19.95." },
		],
		[
			["Unit price", "20.95"],
			["Total", "67.31"],
		],
	);
	expect(checked).toBe(4);
	expect(differences.map(({ position }) => position)).toEqual([0, 20, 42]);
});

test("matches the most specific label and skips ambiguous or historical figures", () => {
	const lines = [
		"The reported TOTAL was 200.",
		"Historical: Total was 200.",
		"Net total: −5.50.",
		"Historisch: Total war 150.",
		"Margin is 12.",
		"Gross total: 12%.",
		"Subtotal was 200.",
		"Total was 200 million.",
		"Total was 2,000.",
	];
	const result = compareReportFigures(
		lines.map((text, position) => ({ text, position })),
		[
			["Total", "250"],
			["Net total", "-5.5"],
			["Margin", "10"],
			["margin", ""],
			["Gross total", "14"],
		],
	);
	expect(result).toEqual({
		checked: 2,
		differences: [
			{
				position: 13,
				phrase: "TOTAL was 200",
				reportValue: "200",
				sheetValue: "250",
				row: 0,
			},
		],
	});
});
