import { describe, expect, it } from "vite-plus/test";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import manifest from "./manifest.json";
import {
	calculateNotice,
	noticeWindowEnd,
	registerRows,
	reminderDate,
	renew,
} from "./reminder";

describe("contract reminder date", () => {
	it.each([
		["2028-04-30", "2028-02-29"],
		["2027-04-30", "2027-02-28"],
		["2027-01-31", "2026-11-30"],
		["2027-02-29", null],
		["03/04/2027", null],
	])("maps notice %s to %s", (notice, reminder) => {
		expect(reminderDate(notice)).toBe(reminder);
	});
});

describe("last notice day", () => {
	it.each([
		["2028-01-31", "1", "1", "2028-02-28"],
		["2027-01-31", "1", "0", "2027-02-28"],
		["2028-02-29", "12", "0", "2029-02-28"],
		["2027-02-29", "12", "0", null],
		["2028-02-29", "1.5", "0", null],
		["2028-02-29", "1", "", null],
		["2028-02-29", "1", "-1", null],
		["2028-02-29", "1", "30", null],
		["9999-12-31", "1", "0", null],
	])(
		"calculates from %s, %s months and %s days",
		(start, term, noticeDays, expected) => {
			expect(calculateNotice({ start, term, noticeDays })).toBe(expected);
		},
	);

	it("counts calendar days through leap February", () => {
		expect(noticeWindowEnd("2028-01-01")).toBe("2028-03-01");
	});
});

it("adds terms to a first-row header register and keeps its entered date and recipients", () => {
	const settings = manifest.config.settings;
	const content = canonicalizeOutputContent({
		kind: "sheet",
		columns: ["A", "B", "C", "D"],
		rows: [
			["Contract", "Notice date", "Recipient ID", "Muted"],
			["Fictional rent", "2028-03-01", "person-a", "Yes"],
			["Fictional support", "2028-02-29", "person-b", "No"],
		],
	});
	if (content.kind !== "sheet") throw new Error("Expected a sheet");
	content.workbook.sheets[0]!.name = settings.sheetName;
	const register = registerRows(content, settings)!;
	const next = renew(content, register, settings.columns, 1, {
		start: "2028-02-29",
		term: "12",
		noticeDays: "30",
	});
	expect(next.rows).toEqual([
		[
			...content.rows[0]!,
			"Start date",
			"Term (months)",
			"Notice period (days)",
		],
		[...content.rows[1]!, "2028-02-29", 12, 30],
		content.rows[2],
	]);
	expect(
		registerRows(next, settings)?.rows.map(({ notice }) => notice),
	).toEqual(["2028-03-01", "2028-02-29"]);
});
