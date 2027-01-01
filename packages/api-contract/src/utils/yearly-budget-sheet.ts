import type { SheetContent } from "../schemas/os-output-content";
import type {
	OsWorkbookCell,
	OsWorkbookSheet,
} from "../schemas/os-output-workbook";
import { projectWorkbook } from "@tedix/api-contract/utils/workbook-literals";

const months = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];
const groups = ["Housing", "Utilities", "Food", "Transport", "Health", "Other"];
const groupColumns = ["B", "C", "D", "E", "F", "G"];
const heading = { bold: true, fillColor: "#e5edf7", textColor: "#183452" };
const amount = { numberFormat: "number", decimals: 2 } as const;

function cell(
	input: string,
	format?: OsWorkbookCell["format"],
	value: OsWorkbookCell["value"] = input,
): OsWorkbookCell {
	return {
		input,
		value,
		...(format && { format }),
	};
}

function tab(
	name: string,
	columns: string[],
	widths: number[],
): OsWorkbookSheet {
	return {
		id: name.toLowerCase(),
		name,
		columns: columns.map((label, index) => ({
			id: `col-${index + 1}`,
			label,
			width: widths[index]!,
			gridLabel: true,
		})),
		rows: [columns.map((label) => cell(label, heading))],
		frozenRows: 1,
		frozenColumns: 1,
	};
}

export function yearlyBudgetSheet(): SheetContent {
	const entryWidths = [62, 104, 104, 104, 104, 104, 104, 104];
	const plan = tab("Plan", ["Month", ...groups, "Plan total"], entryWidths);
	const actual = tab(
		"Actual",
		["Month", ...groups, "Actual total"],
		entryWidths,
	);
	for (const [index, column] of groupColumns.entries())
		actual.rows[0]![index + 1] = cell(
			`=Plan!${column}1`,
			heading,
			groups[index],
		);

	for (const [index, month] of months.entries()) {
		const row = index + 2;
		const entries = `B${row}:G${row}`;
		plan.rows.push([
			cell(month),
			...groups.map(() => null),
			cell(`=SUM(${entries})`, amount, 0),
		]);
		actual.rows.push([
			cell(month),
			...groups.map(() => null),
			cell(`=IF(COUNT(${entries})=0,"",SUM(${entries}))`, amount, ""),
		]);
	}

	const summary = tab(
		"Summary",
		["Month", "Plan", "Actual", "Amount left"],
		[62, 73, 77, 94],
	);
	const year = { ...heading, ...amount };
	summary.rows.push([
		cell("Year", heading),
		cell("=SUM(Plan!H2:H13)", year, 0),
		cell(
			'=IF(COUNT(Actual!H2:H13)=0,"No entry",SUM(Actual!H2:H13))',
			year,
			"No entry",
		),
		cell('=IF(ISNUMBER(C2),B2-C2,"")', year, ""),
	]);
	for (const [index, month] of months.entries()) {
		const entryRow = index + 2;
		const summaryRow = index + 3;
		summary.rows.push([
			cell(month),
			cell(`=Plan!H${entryRow}`, amount, 0),
			cell(
				`=IF(ISNUMBER(Actual!H${entryRow}),Actual!H${entryRow},"No entry")`,
				amount,
				"No entry",
			),
			cell(
				`=IF(ISNUMBER(C${summaryRow}),B${summaryRow}-C${summaryRow},"")`,
				amount,
				"",
			),
		]);
	}

	return projectWorkbook({
		activeSheetId: summary.id,
		sheets: [summary, plan, actual],
	});
}
