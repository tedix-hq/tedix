import { afterEach, describe, expect, it } from "vite-plus/test";
import { workbookFromProjection } from "./os-output-content";
import { evaluateWorkbook } from "./workbook-formulas";

const zone = process.env.TZ;
afterEach(() => {
	if (zone === undefined) delete process.env.TZ;
	else process.env.TZ = zone;
});

const calculate = (...cells: string[]) =>
	evaluateWorkbook(
		workbookFromProjection({
			kind: "sheet",
			columns: cells.map((_, index) => `C${index}`),
			rows: [cells],
		}),
	).sheets[0]!.rows[0]!.map((cell) => cell?.value);

describe("calendar functions", () => {
	// Month end, both clock changes in Europe and America, and a year end.
	it.each(["UTC", "Europe/Berlin", "America/New_York", "Pacific/Auckland"])(
		"give the same day in %s",
		(timeZone) => {
			process.env.TZ = timeZone;
			const plan = (date: string) =>
				calculate(
					date,
					'=TEXT(A1+1,"yyyy-mm-dd ddd")',
					"=WEEKDAY(A1,2)",
					"=DAY(A1)",
					"=ISOWEEKNUM(A1)",
					'=TEXT(WORKDAY(A1,1),"yyyy-mm-dd")',
					"=NETWORKDAYS(A1,A1+6)",
					'=TEXT(EOMONTH(A1,0),"yyyy-mm-dd")',
				).slice(1);
			expect(
				["2026-03-08", "2026-03-29", "2026-03-31", "2026-10-25"].map(plan),
			).toEqual([
				["2026-03-09 Mon", 7, 8, 10, "2026-03-09", 5, "2026-03-31"],
				["2026-03-30 Mon", 7, 29, 13, "2026-03-30", 5, "2026-03-31"],
				["2026-04-01 Wed", 2, 31, 14, "2026-04-01", 5, "2026-03-31"],
				["2026-10-26 Mon", 7, 25, 43, "2026-10-26", 5, "2026-10-31"],
			]);
			expect(plan("2027-01-01")).toEqual([
				"2027-01-02 Sat",
				5,
				1,
				53,
				"2027-01-04",
				5,
				"2027-01-31",
			]);
		},
	);

	it("counts the hours of typed times, also of a shift past midnight", () => {
		const [day, night, hour, minute, error] = calculate(
			"08:00",
			"16:30",
			"=(B1-A1)*24",
			'=MOD("06:30"-"22:00",1)*24',
			"=HOUR(B1)",
			"=MINUTE(B1)",
			"=MOD(5,0)",
		).slice(2);
		expect(day).toBeCloseTo(8.5, 9);
		expect(night).toBeCloseTo(8.5, 9);
		expect([hour, minute, error]).toEqual([16, 30, "#DIV/0!"]);
	});

	it("does not calculate with the first digits of an unclear date", () => {
		expect(calculate("4/5/2026", "=A1+1")[1]).toBe("#VALUE!");
		expect(calculate("3/30/2026", "=DAY(A1+2)")[1]).toBe(1);
	});

	it("counts an empty cell as 0", () => {
		expect(calculate("5", "", "=A1+B1", "=B1*2").slice(2)).toEqual([5, 0]);
	});
});
