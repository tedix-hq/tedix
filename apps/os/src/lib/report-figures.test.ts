import { expect, test } from "vite-plus/test";
import { reviewDocFigures } from "./doc-figure-claims";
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
	const result = compareSavedFigures(doc, [
		{
			title: "Prices",
			tab: "Sheet",
			rows: [["Price", "175"]],
			cells: [{ href: "/price", label: "B1", contributors: [] }],
		},
	]);
	expect(result.map(({ paragraph, status }) => [paragraph, status])).toEqual([
		[1, "checked"],
		[3, "checked"],
	]);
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

test("never uses a generic revenue cell for a month or a monthly cell for the year", () => {
	const passages = [
		{ position: 0, text: "July revenue of 1600. Annual revenue was 18600." },
		{ position: 56, text: "July brought in 1600. Costs were 10500." },
	];
	const sheet = (title: string, value: string, href: string) => ({
		title,
		tab: "Sheet1",
		rows: [["Revenue", value]],
		cells: [{ href, label: "Sheet1!B2", contributors: [] }],
	});
	const annual = sheet("Annual figures", "18600", "/annual");
	const july = sheet("July figures", "1600", "/july");
	expect(
		reviewDocFigures(passages, [annual]).map(({ status }) => status),
	).toEqual(["missing", "checked", "unsupported", "missing"]);
	expect(
		reviewDocFigures(passages, [july]).map(({ status }) => status),
	).toEqual(["checked", "missing", "unsupported", "missing"]);
	expect(
		reviewDocFigures(passages, [annual, july, july]).flatMap((result) =>
			result.status === "checked" ? [result.cell.href] : [],
		),
	).toEqual(["/july", "/annual"]);
});
