import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { expect, it } from "vite-plus/test";
import { describeVersionChanges } from "./version-changes";

type Sheet = Extract<OsOutputContent, { kind: "sheet" }>;

function sheet(header: string, otherValue: string): Sheet {
	const tab = (id: string, label: string, value: string) => ({
		id,
		name: id,
		columns: [{ id: "a", label, width: 120 }],
		rows: [[{ input: value, value }]],
		frozenRows: 0,
		frozenColumns: 0,
	});
	return {
		kind: "sheet",
		columns: [header],
		rows: [["1"]],
		workbook: {
			activeSheetId: "main",
			sheets: [tab("main", header, "1"), tab("other", "Note", otherValue)],
		},
	} as Sheet;
}

// Restoring must not be described as a no-op when only these parts differ.
it("reports a renamed column header", () => {
	expect(
		describeVersionChanges(sheet("Total", "x"), sheet("Amount", "x")),
	).toEqual({
		kind: "summary",
		sentences: ["1 column name differs."],
	});
});

it("reports a change on a sheet that is not active", () => {
	expect(
		describeVersionChanges(sheet("Total", "x"), sheet("Total", "y")),
	).toEqual({
		kind: "summary",
		sentences: ["1 other sheet differs."],
	});
});

it("reports a formula change on the active sheet", () => {
	const current = sheet("Total", "x");
	const earlier = sheet("Total", "x");
	earlier.workbook.sheets[0]!.rows[0]![0] = { input: "=1", value: "1" };
	expect(describeVersionChanges(current, earlier)).toEqual({
		kind: "summary",
		sentences: ["Formulas or formatting differ on this sheet."],
	});
});
