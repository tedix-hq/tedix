import { expect, it } from "vite-plus/test";
import {
	currentRepeatDay,
	dayIn,
	nextRepeatDay,
	repeatStart,
	resumedRepeatDay,
	TaskRepeatSchema,
} from "./task-repeat";

const rule = (cron: string) =>
	TaskRepeatSchema.parse({ cron, timeZone: "Europe/Berlin" });

it("finds the next due day of every kind of rule", () => {
	expect(nextRepeatDay(rule("0 0 * * *"), "2026-12-31")).toBe("2027-01-01");
	// Thursday to Monday, then Monday to Thursday.
	expect(nextRepeatDay(rule("0 0 * * 1,4"), "2026-12-31")).toBe("2027-01-04");
	expect(nextRepeatDay(rule("0 0 * * 1,4"), "2027-01-04")).toBe("2027-01-07");
	expect(nextRepeatDay(rule("0 0 15 * *"), "2026-12-15")).toBe("2027-01-15");
	expect(
		nextRepeatDay({ afterDoneDays: 3, timeZone: "UTC" }, "2027-02-27"),
	).toBe("2027-03-02");
});

it("uses the last day of a shorter month and returns to the chosen one", () => {
	const monthly = rule("0 0 31 * *");
	expect(nextRepeatDay(monthly, "2027-01-31")).toBe("2027-02-28");
	expect(nextRepeatDay(monthly, "2027-02-28")).toBe("2027-03-31");
	expect(nextRepeatDay(monthly, "2026-12-31")).toBe("2027-01-31");
	expect(nextRepeatDay(rule("0 0 30 * *"), "2027-01-31")).toBe("2027-02-28");
});

it("moves a missed task to the newest due day only", () => {
	const mondays = rule("0 0 * * 1");
	expect(currentRepeatDay(mondays, "2026-12-07", "2026-12-29")).toBe(
		"2026-12-28",
	);
	expect(currentRepeatDay(mondays, "2026-12-28", "2027-01-03")).toBe(
		"2026-12-28",
	);
	expect(
		currentRepeatDay(
			{ afterDoneDays: 1, timeZone: "UTC" },
			"2026-12-01",
			"2026-12-29",
		),
	).toBe("2026-12-01");
});

it("reads the day in the rule's own time zone and refuses times of day", () => {
	const evening = new Date("2026-12-29T17:00:00Z");
	expect(dayIn("Asia/Bangkok", evening)).toBe("2026-12-30");
	expect(dayIn("Europe/Berlin", evening)).toBe("2026-12-29");
	for (const cron of ["0 9 * * *", "0 0 1 * 1", "0 0 32 * *", "* * * * *"])
		expect(TaskRepeatSchema.safeParse({ cron, timeZone: "UTC" }).success).toBe(
			false,
		);
});

it("starts a tedi as the due day begins where the person is", () => {
	// Midnight in Berlin, in winter and in summer time.
	expect(repeatStart(rule("0 0 * * *"), "2027-01-04")).toBe(
		"2027-01-03T23:00:00.000Z",
	);
	expect(repeatStart(rule("0 0 * * *"), "2027-07-05")).toBe(
		"2027-07-04T22:00:00.000Z",
	);
});

it("leaves out the days that passed during a pause", () => {
	const mondays = rule("0 0 * * 1");
	expect(resumedRepeatDay(mondays, "2027-01-04", "2027-01-13")).toBe(
		"2027-01-18",
	);
	expect(resumedRepeatDay(mondays, "2027-01-04", "2027-01-11")).toBe(
		"2027-01-11",
	);
	expect(resumedRepeatDay(mondays, "2027-01-18", "2027-01-13")).toBe(
		"2027-01-18",
	);
	expect(
		resumedRepeatDay(
			{ afterDoneDays: 3, timeZone: "UTC" },
			"2027-01-04",
			"2027-01-13",
		),
	).toBe("2027-01-13");
});
