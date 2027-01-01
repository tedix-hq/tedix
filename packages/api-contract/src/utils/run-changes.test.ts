import { describe, expect, test } from "vite-plus/test";
import { compareRuns } from "./run-changes";

const table = (...rows: string[]) =>
	["| Item | Price |", "| --- | --- |", ...rows].join("\n");

describe("compareRuns", () => {
	test("names exactly the new, changed and removed rows", () => {
		expect(
			compareRuns(
				table("| Apples | 2.00 |", "| Bread | 3.10 |", "| Milk | 1.20 |"),
				`Checked today.\n\n${table("| Milk | 1.20 |", "| Apples | **2.40** |", "| Eggs | 4.00 |")}`,
			),
		).toEqual({
			status: "changed",
			by: "row",
			items: [
				{
					kind: "changed",
					name: "Apples",
					values: [{ label: "Price", before: "2.00", after: "2.40" }],
				},
				{
					kind: "new",
					name: "Eggs",
					values: [{ label: "Price", after: "4.00" }],
				},
				{
					kind: "removed",
					name: "Bread",
					values: [{ label: "Price", before: "3.10" }],
				},
			],
		});
	});

	test("never calls a result it cannot compare unchanged", () => {
		expect(compareRuns(table("| Milk | 1 |"), "The site was down.")).toEqual({
			status: "not_comparable",
			reason: "layout",
		});
		expect(compareRuns("Same words.", "Same words.")).toEqual({
			status: "not_comparable",
			reason: "no_structure",
		});
		expect(compareRuns("# Stock\nFull", "# Stock\nFull")).toEqual({
			status: "unchanged",
			by: "section",
		});
	});
});
