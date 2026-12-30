import { expect, it } from "vite-plus/test";
import {
	atLocalClock,
	chatScheduleWords,
	nextCalendarRun,
	nextRunAfter,
} from "./chat-schedule-time";

const berlin = "Europe/Berlin";
const now = Date.parse("2026-12-29T19:12:00Z");
const monday = atLocalClock("2027-01-04T09:00", berlin);

it("keeps weekday and chosen-day tasks at the local time after a clock change", () => {
	const friday = Date.parse("2027-03-26T08:00:00Z");
	const weekdays = {
		frequency: "weekly" as const,
		days: [1, 2, 3, 4, 5],
		time: "09:00",
	};
	const at = nextCalendarRun(weekdays, berlin, friday);
	expect(new Date(at).toISOString()).toBe("2027-03-29T07:00:00.000Z");
	expect(
		chatScheduleWords(
			{ at, calendarRepeat: weekdays, timeZone: berlin },
			friday,
		),
	).toBe("Every weekday at 9:00 (Europe/Berlin), first time on 29 March");
	expect(
		nextCalendarRun(
			{ frequency: "weekly", days: [2, 5], time: "10:30" },
			berlin,
			Date.parse("2027-03-26T09:30:00Z"),
		),
	).toBe(Date.parse("2027-03-30T08:30:00Z"));
});

it("uses the first valid minute in a spring gap and runs only once in an autumn fold", () => {
	const repeat = { frequency: "weekly" as const, days: [0], time: "02:30" };
	expect(
		nextCalendarRun(repeat, berlin, Date.parse("2027-03-28T00:00:00Z")),
	).toBe(Date.parse("2027-03-28T01:00:00Z"));
	expect(
		nextCalendarRun(repeat, berlin, Date.parse("2027-10-31T00:00:00Z")),
	).toBe(Date.parse("2027-10-31T00:30:00Z"));
	expect(
		nextCalendarRun(repeat, berlin, Date.parse("2027-10-31T00:30:00Z")),
	).toBe(Date.parse("2027-11-07T01:30:00Z"));
});

it("skips months without a 31st and runs on the first when that is selected", () => {
	const now = Date.parse("2027-01-31T08:00:00Z");
	const repeat = { frequency: "monthly", day: 31, time: "09:00" } as const;
	expect(nextCalendarRun(repeat, berlin, now)).toBe(
		Date.parse("2027-03-31T07:00:00Z"),
	);
	const first = { ...repeat, day: 1 };
	const at = nextCalendarRun(first, berlin, now);
	expect(at).toBe(Date.parse("2027-02-01T08:00:00Z"));
	expect(
		chatScheduleWords({ at, calendarRepeat: first, timeZone: berlin }, now),
	).toBe(
		"On the 1st of each month at 9:00 (Europe/Berlin), first time on 1 February",
	);
});

it("keeps nine o'clock at nine when the clocks change", () => {
	const week = { dueAt: monday, repeatMs: 7 * 86_400_000, timeZone: berlin };
	expect(new Date(monday).toISOString()).toBe("2027-01-04T08:00:00.000Z");
	expect(new Date(nextRunAfter(week, monday)).toISOString()).toBe(
		"2027-01-11T08:00:00.000Z",
	);
	// Germany moves its clocks on 28 March 2027; missed runs are skipped.
	expect(
		new Date(
			nextRunAfter(week, Date.parse("2027-03-28T10:00:00Z")),
		).toISOString(),
	).toBe("2027-03-29T07:00:00.000Z");
});

it("says a schedule the way people do", () => {
	const words = (at: number, repeatMinutes?: number) =>
		chatScheduleWords({ at, repeatMinutes, timeZone: berlin }, now);
	expect(words(monday, 10_080)).toBe(
		"Every Monday at 9:00, first time on 4 January 2027",
	);
	expect(words(monday)).toBe("On Monday 4 January 2027 at 9:00");
	expect(words(monday, 1_440)).toBe(
		"Every day at 9:00, first time on 4 January 2027",
	);
	expect(words(monday, 20_160)).toBe(
		"Every 2 weeks on Monday at 9:00, first time on 4 January 2027",
	);
	expect(words(now + 120_000, 30)).toBe(
		"Every 30 minutes, first time in 2 minutes",
	);
	expect(words(now + 120_000)).toBe("In 2 minutes");
});
