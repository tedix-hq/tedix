/**
 * The one timestamp/duration dialect for every Tedix OS surface. Rows and
 * chips use `relativeTime`; detail headers use `absoluteTime`; durations use
 * `formatDurationMs`/`formatDurationBetween`. Never fall back to raw
 * `toLocaleString()`/`toLocaleDateString()` — numeric locale dates ("8/6/2026")
 * are banned from the UI.
 *
 * The operator's stored locale and time zone (`osLocale`/`osTimeZone`) select
 * the month NAMES and the wall clock; they do not select the format. Every
 * option bag below still pins `month: "short"`, so a stored locale translates
 * "Aug" and never degrades a date to digits — the ban above is on numeric
 * dates, not on localization.
 */

import { formatNumber, osLocale, osTimeZone } from "@/lib/format";

/** Kept self-contained so the sandbox SDK can use the same date formatter. */
export function createDateFormatter(
	locale: () => string,
	timeZone: () => string | undefined,
) {
	const cache = new Map<string, Intl.DateTimeFormat>();
	function formatter(
		options: Intl.DateTimeFormatOptions,
		language: Intl.LocalesArgument,
	) {
		const resolved = { timeZone: timeZone(), ...options };
		const key = JSON.stringify([
			Array.isArray(language) ? language.map(String) : String(language),
			resolved,
		]);
		let value = cache.get(key);
		if (!value) {
			value = new Intl.DateTimeFormat(language, resolved);
			cache.set(key, value);
		}
		return value;
	}
	return {
		format(
			value: Date | number | string,
			options: Intl.DateTimeFormatOptions = {
				dateStyle: "medium",
				timeStyle: "short",
			},
			language: Intl.LocalesArgument = locale(),
		) {
			const instant =
				typeof value === "string" ? Date.parse(value) : Number(value);
			return Number.isFinite(instant)
				? formatter(options, language).format(instant)
				: "—";
		},
		parts(
			value: Date | number,
			options: Intl.DateTimeFormatOptions,
			language: Intl.LocalesArgument = locale(),
		) {
			return formatter(options, language).formatToParts(value);
		},
	};
}

export const { format: formatDateTime, parts: dateTimeParts } =
	createDateFormatter(osLocale, osTimeZone);

/** Clock time in the person's format, in the given zone or their own zone. */
export function formatClockTime(
	at: Date | number,
	timeZone = osTimeZone(),
	locale = osLocale(),
): string {
	return formatDateTime(at, { timeStyle: "short", timeZone }, locale);
}

/** Format a saved wall time without shifting it into the person's time zone. */
export function formatWallClockTime(time: string): string {
	return formatClockTime(new Date(`2000-01-01T${time}:00Z`), "UTC");
}

/** A schedule instant with a month-name date and the same clock as its recurrence. */
export function formatScheduleTimestamp(
	iso: string,
	timeZone = osTimeZone(),
): string {
	const at = new Date(normalizeD1Timestamp(iso));
	if (Number.isNaN(at.getTime())) return iso;
	const date = formatDateTime(at, {
		month: "short",
		day: "numeric",
		year: "numeric",
		timeZone,
	});
	return `${date}, ${formatClockTime(at, timeZone)}`;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const relativeUnits = [
	{ unit: "minute", ms: MINUTE_MS, rollover: 60 },
	{ unit: "hour", ms: HOUR_MS, rollover: 24 },
	{ unit: "day", ms: DAY_MS, rollover: 7 },
] as const;
const relativeFormatters = new Map<string, Intl.RelativeTimeFormat>();

function relativeLabel(
	locale: string,
	value: number,
	unit: Intl.RelativeTimeFormatUnit,
): string {
	let formatter = relativeFormatters.get(locale);
	if (!formatter) {
		formatter = new Intl.RelativeTimeFormat(locale, {
			numeric: "auto",
			style: "short",
		});
		relativeFormatters.set(locale, formatter);
	}
	return formatter.format(value, unit);
}

/** A database time without a zone is UTC; Date.parse would read it as local time. */
export function normalizeD1Timestamp(iso: string): string {
	return /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(iso)
		? `${iso.replace(" ", "T")}Z`
		: iso;
}

/**
 * Compact relative timestamp with sensible cutoffs:
 * "just now" → "5m ago" → "3h ago" → "3d ago", then "Aug 6" (same year) and
 * "Aug 6, 2025" (cross-year). Future instants use the same rounded cutoffs
 * and read "in 5m", "in 17h" or "in 3d". Empty string for unparseable input.
 */
export function relativeTime(iso: string, now: Date = new Date()): string {
	const then = Date.parse(normalizeD1Timestamp(iso));
	if (Number.isNaN(then)) return "";
	const delta = now.getTime() - then;
	const elapsed = Math.abs(delta);
	const locale = osLocale();
	const english = locale.startsWith("en");
	if (elapsed < 45_000)
		return english ? "just now" : relativeLabel(locale, 0, "second");

	for (const { unit, ms, rollover } of relativeUnits) {
		const rounded = Math.round(elapsed / ms);
		if (rounded < rollover) {
			if (!english)
				return relativeLabel(locale, delta < 0 ? rounded : -rounded, unit);
			const label = `${rounded}${unit[0]}`;
			return delta < 0 ? `in ${label}` : `${label} ago`;
		}
	}

	const date = new Date(then);
	const options: Intl.DateTimeFormatOptions = {
		month: "short",
		day: "numeric",
	};
	if (
		dayKey(date.toISOString()).slice(0, 4) !==
		dayKey(now.toISOString()).slice(0, 4)
	)
		options.year = "numeric";
	return formatDateTime(date, options);
}

/** Full instant for detail rows and `title` attributes: "Aug 2, 2026, 10:47 PM". */
export function absoluteTime(iso: string): string {
	const date = new Date(normalizeD1Timestamp(iso));
	if (Number.isNaN(date.getTime())) return iso;
	const timeZone = osTimeZone();
	return formatDateTime(date, {
		month: "short",
		day: "numeric",
		year: "numeric",
		hour: "numeric",
		minute: "2-digit",
		...(timeZone ? { timeZone } : {}),
	});
}

/**
 * Compact deadline label for one-line meta rows: "Oct 20" for a date-only
 * value, "Oct 20, 6:00 PM" for an instant; the year appears only when it is
 * not the current one.
 */
export function shortDeadline(iso: string, now: Date = new Date()): string {
	const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(iso);
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const timeZone = dateOnly ? "UTC" : osTimeZone();
	const options: Intl.DateTimeFormatOptions = {
		month: "short",
		day: "numeric",
		...(dateOnly ? {} : { hour: "numeric", minute: "2-digit" }),
		...(timeZone ? { timeZone } : {}),
	};
	if (
		dayKey(date.toISOString(), timeZone).slice(0, 4) !==
		dayKey(now.toISOString()).slice(0, 4)
	)
		options.year = "numeric";
	return formatDateTime(date, options);
}

/**
 * Calendar day for date-only values: "Aug 10, 2026".
 *
 * Formatted in UTC deliberately. A bare `YYYY-MM-DD` parses as UTC midnight,
 * so rendering it in a negative-offset local zone shows the PREVIOUS day — a
 * snapshot dated Aug 10 would read as Aug 9. A date-only value has no instant
 * to localize; it is the label the producer wrote.
 */
export function absoluteDate(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	// Stays UTC and locale-following for month names only: a date-only value has
	// no instant, so the operator's ZONE must not shift it a day either way.
	return formatDateTime(date, {
		month: "short",
		day: "numeric",
		year: "numeric",
		timeZone: "UTC",
	});
}

/**
 * One duration dialect: "420ms" → "3.2s" → "1m 04s" (exact minutes drop the
 * seconds: "2m") → "1h 3m". Null for absent/NaN input so callers can skip the
 * row entirely.
 */
export function formatDurationMs(ms: number | null | undefined): string | null {
	if (ms == null || !Number.isFinite(ms)) return null;
	if (ms < 1000) return `${formatNumber(Math.round(ms))}ms`;
	const tenths = Math.round(ms / 100) / 10;
	if (tenths < 60) return `${formatNumber(tenths)}s`;
	let minutes = Math.floor(ms / MINUTE_MS);
	if (minutes < 60) {
		let rest = Math.round((ms % MINUTE_MS) / 1000);
		if (rest === 60) {
			minutes += 1;
			rest = 0;
		}
		return rest === 0
			? `${formatNumber(minutes)}m`
			: `${formatNumber(minutes)}m ${formatNumber(rest, { minimumIntegerDigits: 2 })}s`;
	}
	const hours = Math.floor(minutes / 60);
	const restMinutes = minutes % 60;
	return restMinutes === 0
		? `${formatNumber(hours)}h`
		: `${formatNumber(hours)}h ${formatNumber(restMinutes)}m`;
}

/** Duration between two instants; null unless both parse and the range is sane. */
export function formatDurationBetween(
	startedAt?: string | null,
	completedAt?: string | null,
): string | null {
	if (!startedAt || !completedAt) return null;
	const start = Date.parse(normalizeD1Timestamp(startedAt));
	const end = Date.parse(normalizeD1Timestamp(completedAt));
	if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
	return formatDurationMs(end - start);
}

/** The start of today in the operator's time zone, as an ISO instant. */
export function startOfToday(now = new Date()): string {
	return startOfCalendarDay(now, 0);
}

/** The start of the next calendar day in the operator's time zone. */
export function startOfTomorrow(now = new Date()): string {
	return startOfCalendarDay(now, 1);
}

function startOfCalendarDay(now: Date, daysAhead: number): string {
	const timeZone = osTimeZone();
	if (!timeZone) {
		const day = new Date(now);
		if (daysAhead) day.setDate(day.getDate() + daysAhead);
		day.setHours(0, 0, 0, 0);
		return day.toISOString();
	}

	const todayAsUtc = Date.parse(
		`${dayKey(now.toISOString(), timeZone)}T00:00:00Z`,
	);
	const targetAsUtc = todayAsUtc + daysAhead * DAY_MS;
	const targetDay = new Date(targetAsUtc).toISOString().slice(0, 10);
	const localDay = (instant: number) =>
		dayKey(new Date(instant).toISOString(), timeZone);

	// Try the offsets on both sides of midnight. If midnight occurs twice,
	// use its first occurrence.
	let before = targetAsUtc - DAY_MS;
	let after = targetAsUtc + DAY_MS;
	const candidates = [before, after].map(
		(instant) => targetAsUtc - zoneOffsetMs(instant, timeZone),
	);
	for (const candidate of candidates.sort((a, b) => a - b)) {
		if (
			localDay(candidate) === targetDay &&
			localDay(candidate - 1) < targetDay
		)
			return new Date(candidate).toISOString();
	}

	// If midnight was skipped, find the first instant on or after the date.
	while (after - before > 1) {
		const middle = Math.floor((before + after) / 2);
		if (localDay(middle) < targetDay) {
			before = middle;
		} else {
			after = middle;
		}
	}
	return new Date(after).toISOString();
}

function zoneOffsetMs(instant: number, timeZone: string): number {
	const offset = dateTimeParts(
		instant,
		{ timeZone, timeZoneName: "longOffset" },
		"en",
	).find((part) => part.type === "timeZoneName")?.value;
	if (!offset || offset === "GMT") return 0;
	const [hours = 0, minutes = 0, seconds = 0] = offset
		.slice(4)
		.split(":")
		.map(Number);
	const sign = offset[3] === "-" ? -1 : 1;
	return sign * (hours * HOUR_MS + minutes * MINUTE_MS + seconds * 1000);
}

/** The calendar day of an instant on the operator's wall clock, as `YYYY-MM-DD`. */
export function dayKey(iso: string, timeZone = osTimeZone()): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	const parts = dateTimeParts(
		date,
		{
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			timeZone,
		},
		"en-CA",
	);
	const part = (type: Intl.DateTimeFormatPartTypes) =>
		parts.find((item) => item.type === type)?.value;
	return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Step back from a calendar key in UTC so daylight saving cannot shift the date. */
export function previousDayKey(key: string): string {
	const [year, month, date] = key.split("-").map(Number);
	const day = new Date(0);
	day.setUTCFullYear(year!, month! - 1, date! - 1);
	return dayKey(day.toISOString(), "UTC");
}

/**
 * Heading for a day of a list grouped by day: "Today", "Yesterday", then
 * "Mon, Aug 6" and "Aug 6, 2025" for another year.
 */
export function dayHeading(iso: string, now: Date = new Date()): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	const key = dayKey(iso);
	const today = dayKey(now.toISOString());
	if (key === today) return "Today";
	if (key === previousDayKey(today)) return "Yesterday";
	const timeZone = osTimeZone();
	const sameYear = key.slice(0, 4) === today.slice(0, 4);
	return formatDateTime(date, {
		month: "short",
		day: "numeric",
		...(sameYear ? { weekday: "short" } : { year: "numeric" }),
		...(timeZone ? { timeZone } : {}),
	});
}
