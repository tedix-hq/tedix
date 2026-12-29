import { expect, it } from "vite-plus/test";
import {
	atLocalClock,
	chatScheduleWords,
	nextRunAfter,
} from "./chat-schedule-time";

const berlin = "Europe/Berlin";
const now = Date.parse("2026-12-29T19:12:00Z");
const monday = atLocalClock("2027-01-04T09:00", berlin);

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
