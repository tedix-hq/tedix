const MINUTE = 60_000;
const DAY = 86_400_000;
const WEEK = 7 * DAY;

/** The wall clock in a time zone, as YYYY-MM-DDTHH:mm. */
export function localClock(at: number, timeZone: string): string {
	return new Intl.DateTimeFormat("sv-SE", {
		timeZone,
		dateStyle: "short",
		timeStyle: "short",
	})
		.format(at)
		.replace(" ", "T");
}

/** The moment a wall clock shows this time. A time the clocks skip moves on. */
export function atLocalClock(clock: string, timeZone: string): number {
	const wanted = Date.parse(`${clock}Z`);
	const shift = (at: number) =>
		Date.parse(`${localClock(at, timeZone)}Z`) -
		Math.floor(at / MINUTE) * MINUTE;
	const near = wanted - shift(wanted);
	return wanted - shift(near);
}

/**
 * The first run after `now`. Whole days keep their time of day in the person's
 * time zone, so 9:00 stays 9:00 when the clocks change.
 */
export function nextRunAfter(
	schedule: { dueAt: number; repeatMs: number; timeZone: string | null },
	now: number,
): number {
	const { dueAt, repeatMs, timeZone } = schedule;
	let periods = Math.max(1, Math.floor((now - dueAt) / repeatMs));
	const run = () => {
		const at = dueAt + periods * repeatMs;
		if (!timeZone || repeatMs % DAY !== 0) return at;
		const start = Date.parse(`${localClock(dueAt, timeZone)}Z`);
		return atLocalClock(
			new Date(start + periods * repeatMs).toISOString().slice(0, 16),
			timeZone,
		);
	};
	while (run() <= now) periods += 1;
	return run();
}

const clockTime = (at: number, timeZone: string) =>
	localClock(at, timeZone).slice(11).replace(/^0/, "");

function dayName(at: number, timeZone: string, now: number, weekday: boolean) {
	const year = (time: number) => localClock(time, timeZone).slice(0, 4);
	return new Intl.DateTimeFormat("en-GB", {
		timeZone,
		day: "numeric",
		month: "long",
		...(weekday ? { weekday: "long" } : {}),
		...(year(at) === year(now) ? {} : { year: "numeric" }),
	}).format(at);
}

/** "Every Monday at 9:00", "Every 2 hours"; without a next run the time is left out. Null when it runs once. */
export function repeatPhrase(
	repeatMinutes: number | null | undefined,
	at: number | null,
	timeZone: string,
): string | null {
	if (!repeatMinutes) return null;
	const every = (count: number, unit: string) =>
		count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
	const repeatMs = repeatMinutes * MINUTE;
	if (repeatMs % DAY !== 0)
		return repeatMinutes % 60 === 0
			? every(repeatMinutes / 60, "hour")
			: every(repeatMinutes, "minute");
	const weekly = repeatMs % WEEK === 0;
	const count = repeatMs / (weekly ? WEEK : DAY);
	const often = every(count, weekly ? "week" : "day");
	if (at === null) return often;
	const time = clockTime(at, timeZone);
	if (!weekly) return `${often} at ${time}`;
	const day = new Intl.DateTimeFormat("en-GB", {
		timeZone,
		weekday: "long",
	}).format(at);
	return `${count === 1 ? `Every ${day}` : `${often} on ${day}`} at ${time}`;
}

/** "Every Monday at 9:00, first time on 4 January" or "On Monday 4 January at 9:00". */
export function chatScheduleWords(
	schedule: { at: number; repeatMinutes?: number; timeZone?: string },
	now: number,
): string {
	const { at, repeatMinutes } = schedule;
	const timeZone = schedule.timeZone ?? "UTC";
	const wait = Math.max(1, Math.round((at - now) / MINUTE));
	const zone = schedule.timeZone ? "" : " (UTC)";
	const soon =
		wait < 60 ? `in ${wait} ${wait === 1 ? "minute" : "minutes"}` : null;
	const repeat = repeatPhrase(repeatMinutes, at, timeZone);
	if (!repeat)
		return soon
			? soon.replace("in", "In")
			: `On ${dayName(at, timeZone, now, true).replace(",", "")} at ${clockTime(at, timeZone)}${zone}`;
	const clocked = repeat.includes(" at ");
	return `${repeat}${clocked ? zone : ""}, first time ${
		soon ??
		`on ${dayName(at, timeZone, now, false)}${clocked ? "" : ` at ${clockTime(at, timeZone)}${zone}`}`
	}`;
}
