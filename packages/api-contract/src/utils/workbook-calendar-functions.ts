import { readDates } from "./workbook-dates";
import {
	spreadsheetDate,
	spreadsheetSerial,
	workbookDateInputSerial,
} from "./workbook-number-format";

const DAY_MS = 86_400_000;
const VALUE = "#VALUE!";
const NUM = "#NUM!";

/** A time of day such as 16:30 or 4:30 pm, as a part of one day. */
function clockTime(text: string): number | undefined {
	const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap])\.?m\.?)?$/i.exec(
		text.trim(),
	);
	if (!match) return undefined;
	let hour = Number(match[1]);
	const minute = Number(match[2]),
		second = Number(match[3] ?? 0);
	if (match[4]) {
		if (hour < 1 || hour > 12) return undefined;
		hour = (hour % 12) + (match[4].toLowerCase() === "p" ? 12 : 0);
	}
	// 24:00 ends a day.
	if (minute > 59 || second > 59) return undefined;
	if (hour > 24 || (hour === 24 && (minute || second))) return undefined;
	return (hour * 3600 + minute * 60 + second) / 86400;
}

/** A date as written on paper: 30.03.2026, or 3/30/2026. */
const WRITTEN_DATE = /^\d{1,2}([-/.])\d{1,2}\1\d{4}$/;

const serialOfDay = (year: number, month: number, day: number) =>
	spreadsheetSerial(new Date(Date.UTC(year, month - 1, day)));

/**
 * The number behind a date or time written as text, such as 2026-03-30 or
 * 16:30. Undefined for other text, NaN for a date with two readings (4/5/2026).
 */
function dateTextSerial(text: string): number | undefined {
	const input = text.trim();
	const serial =
		workbookDateInputSerial(input, { numberFormat: "date" }) ??
		clockTime(input);
	if (serial !== undefined || !WRITTEN_DATE.test(input)) return serial;
	const [date, second] = readDates(input, "mdy");
	return date && !second ? serialOfDay(...date) : Number.NaN;
}

/**
 * What calculating with `value` uses. The formula library would read only the
 * first digits of a date or time: 2026 or 16.
 */
export function dateOperand(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const serial = dateTextSerial(value) ?? value;
	return Number.isNaN(serial) ? new Error(VALUE) : serial;
}

/** A date argument as its number; NaN when it is no date. */
export function dateSerial(value: unknown): number {
	if (typeof value !== "string" || Number.isFinite(Number(value)))
		return Number(value);
	const serial = dateTextSerial(value);
	if (serial !== undefined && !Number.isNaN(serial)) return serial;
	// Such as "March 30, 2026". A day without a year is not a date here.
	const date = new Date(/\b\d{4}\b/.test(value) ? value : Number.NaN);
	return serialOfDay(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

function serialOf(value: unknown): number {
	const serial = dateSerial(value);
	if (!Number.isFinite(serial)) throw new Error(VALUE);
	if (serial < 0) throw new Error(NUM);
	return serial;
}

/**
 * A date's own day at midnight UTC. Every calculation stays in UTC, so the
 * reader's time zone and its clock changes cannot move a date.
 */
const dayOf = (value: unknown) => spreadsheetDate(Math.floor(serialOf(value)));
const shiftDay = (date: Date, days: number) =>
	new Date(date.getTime() + days * DAY_MS);

function wholeNumber(value: unknown, fallback?: number): number {
	if (value === undefined && fallback !== undefined) return fallback;
	const number = Math.trunc(Number(value));
	if (!Number.isFinite(number)) throw new Error(VALUE);
	return number;
}

/** The weekday a week starts on (Sunday is 0) for a numbering type. */
function weekStart(type: number): number {
	if (type === 1) return 0;
	if (type === 2) return 1;
	if (type >= 11 && type <= 17) return (type - 10) % 7;
	throw new Error(NUM);
}

function weekday(value: unknown, rawType?: unknown): number {
	const type = wholeNumber(rawType, 1);
	const day = dayOf(value).getUTCDay();
	if (type === 3) return (day + 6) % 7;
	return ((day - weekStart(type) + 7) % 7) + 1;
}

function isoWeek(value: unknown): number {
	const date = dayOf(value);
	const thursday = shiftDay(date, 4 - (date.getUTCDay() || 7));
	const january = Date.UTC(thursday.getUTCFullYear(), 0, 1);
	return Math.floor((thursday.getTime() - january) / DAY_MS / 7) + 1;
}

function weekNumber(value: unknown, rawType?: unknown): number {
	const type = wholeNumber(rawType, 1);
	if (type === 21) return isoWeek(value);
	const date = dayOf(value);
	const january = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
	const lead = (january.getUTCDay() - weekStart(type) + 7) % 7;
	return (
		Math.floor(((date.getTime() - january.getTime()) / DAY_MS + lead) / 7) + 1
	);
}

/** Which weekdays are free: Excel's numbers, or "0000011" from Monday on. */
function freeDays(weekend: unknown): (day: number) => boolean {
	if (typeof weekend === "string" && /^[01]{7}$/.test(weekend))
		return (day) => weekend[(day + 6) % 7] === "1";
	const type = wholeNumber(weekend ?? undefined, 1);
	if (type >= 1 && type <= 7) {
		const first = (type + 5) % 7;
		return (day) => day === first || day === (first + 1) % 7;
	}
	if (type >= 11 && type <= 17) return (day) => day === type - 11;
	throw new Error(NUM);
}

function workingDay(weekend: unknown, holidays: unknown) {
	const free = freeDays(weekend);
	const off = new Set(
		[holidays]
			.flat(Infinity)
			.filter((day) => day !== undefined && day !== null && day !== "")
			.map((day) => dayOf(day).getTime()),
	);
	return (date: Date) => !free(date.getUTCDay()) && !off.has(date.getTime());
}

/** Longer spans than any sheet needs would only block the page. */
const MAX_DAYS = 400_000;

function networkDays(
	start: unknown,
	end: unknown,
	weekend: unknown,
	holidays: unknown,
): number {
	const works = workingDay(weekend, holidays);
	let [from, to] = [dayOf(start), dayOf(end)];
	const sign = from > to ? -1 : 1;
	if (sign < 0) [from, to] = [to, from];
	if ((to.getTime() - from.getTime()) / DAY_MS > MAX_DAYS) throw new Error(NUM);
	let total = 0;
	for (let day = from; day <= to; day = shiftDay(day, 1))
		if (works(day)) total++;
	return total * sign;
}

function workday(
	start: unknown,
	rawDays: unknown,
	weekend: unknown,
	holidays: unknown,
): number {
	const works = workingDay(weekend, holidays);
	const days = wholeNumber(rawDays);
	const step = days < 0 ? -1 : 1;
	let date = dayOf(start);
	let left = Math.abs(days);
	for (let tries = 0; left > 0; tries++) {
		if (tries > MAX_DAYS) throw new Error(NUM);
		date = shiftDay(date, step);
		if (works(date)) left--;
	}
	return spreadsheetSerial(date);
}

/** Seconds into the day, past the noise a fraction of a day carries. */
const seconds = (value: unknown) => {
	const serial = serialOf(value);
	return Math.round((serial - Math.floor(serial)) * 86400) % 86400;
};

/** Every `throw` here names a cell error, which the parser shows as such. */
export const WORKBOOK_CALENDAR_FUNCTIONS: Record<
	string,
	(args: unknown[]) => number
> = {
	YEAR: ([date]) => dayOf(date).getUTCFullYear(),
	MONTH: ([date]) => dayOf(date).getUTCMonth() + 1,
	DAY: ([date]) => dayOf(date).getUTCDate(),
	HOUR: ([time]) => Math.floor(seconds(time) / 3600),
	MINUTE: ([time]) => Math.floor(seconds(time) / 60) % 60,
	SECOND: ([time]) => seconds(time) % 60,
	DATEVALUE: ([text]) => {
		if (typeof text !== "string") throw new Error(VALUE);
		return Math.floor(serialOf(text));
	},
	TIMEVALUE: ([text]) => {
		if (typeof text !== "string") throw new Error(VALUE);
		return seconds(text) / 86400;
	},
	DAYS: ([end, start]) =>
		Math.floor(serialOf(end)) - Math.floor(serialOf(start)),
	WEEKDAY: ([date, type]) => weekday(date, type),
	WEEKNUM: ([date, type]) => weekNumber(date, type),
	ISOWEEKNUM: ([date]) => isoWeek(date),
	EOMONTH: ([start, months]) => {
		const date = dayOf(start);
		return spreadsheetSerial(
			new Date(
				Date.UTC(
					date.getUTCFullYear(),
					date.getUTCMonth() + wholeNumber(months) + 1,
					0,
				),
			),
		);
	},
	NETWORKDAYS: ([start, end, holidays]) =>
		networkDays(start, end, undefined, holidays),
	"NETWORKDAYS.INTL": ([start, end, weekend, holidays]) =>
		networkDays(start, end, weekend, holidays),
	WORKDAY: ([start, days, holidays]) =>
		workday(start, days, undefined, holidays),
	"WORKDAY.INTL": ([start, days, weekend, holidays]) =>
		workday(start, days, weekend, holidays),
};
