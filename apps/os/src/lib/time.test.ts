import { afterEach, describe, expect, it } from "vite-plus/test";
import { formatNumber, setOsFormattingPreferences } from "@/lib/format";
import { resolveOsLocale } from "@/shared/os-locale";
import {
	absoluteTime,
	dayHeading,
	relativeTime,
	startOfToday,
	startOfTomorrow,
} from "@/lib/time";

const now = new Date("2026-08-15T12:00:00Z");
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

afterEach(() => setOsFormattingPreferences({ locale: null, timezone: null }));

it("starts in German for German browsers and gives a saved locale precedence", () => {
	expect(resolveOsLocale(null, "de-AT")).toBe("de-AT");
	expect(resolveOsLocale(null, "en-GB")).toBe("en-US");
	expect(resolveOsLocale(null, "fr-FR")).toBe("en-US");
	expect(resolveOsLocale("en-US", "de-DE")).toBe("en-US");
	expect(resolveOsLocale("de-DE", "en-US")).toBe("de-DE");
});

it("uses default number and date formatting when saved preferences are invalid", () => {
	const localNow = new Date(2026, 7, 6, 1);
	setOsFormattingPreferences({ locale: "de-DE", timezone: "UTC" });
	setOsFormattingPreferences({ locale: "en_US", timezone: "Bad/Zone" });
	expect(formatNumber(1234)).toBe("1,234");
	expect(startOfToday(localNow)).toBe(new Date(2026, 7, 6).toISOString());
});

it.each([
	[59.4 * minute, "59m ago", "in 59m"],
	[59.7 * minute, "1h ago", "in 1h"],
	[23.4 * hour, "23h ago", "in 23h"],
	[23.8 * hour, "1d ago", "in 1d"],
	[6.4 * day, "6d ago", "in 6d"],
	[6.8 * day, "Aug 8", "Aug 22"],
])("selects a unit after rounding a %d ms offset", (offset, past, future) => {
	setOsFormattingPreferences({ locale: "en-US", timezone: "UTC" });
	expect(relativeTime(new Date(+now - offset).toISOString(), now)).toBe(past);
	expect(relativeTime(new Date(+now + offset).toISOString(), now)).toBe(future);
});

it("uses the same rollovers for localized past and future labels", () => {
	const locale = "de-DE";
	setOsFormattingPreferences({ locale, timezone: "UTC" });
	const relative = new Intl.RelativeTimeFormat(locale, {
		numeric: "auto",
		style: "short",
	});
	const date = new Intl.DateTimeFormat(locale, {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});
	for (const sign of [-1, 1]) {
		const instantAt = (offset: number) => new Date(+now + sign * offset);
		expect(relativeTime(instantAt(59.7 * minute).toISOString(), now)).toBe(
			relative.format(sign, "hour"),
		);
		expect(relativeTime(instantAt(23.8 * hour).toISOString(), now)).toBe(
			relative.format(sign, "day"),
		);
		const dateInstant = instantAt(6.8 * day);
		expect(relativeTime(dateInstant.toISOString(), now)).toBe(
			date.format(dateInstant),
		);
	}
});

it("reads a database time without a zone as UTC", () => {
	const utc = "2026-08-06T02:00:00Z";
	for (const stored of ["2026-08-06 02:00:00", "2026-08-06T02:00:00"]) {
		expect(relativeTime(stored, new Date(utc))).toBe("just now");
		expect(absoluteTime(stored)).toBe(absoluteTime(utc));
	}
	expect(absoluteTime("2026-08-05T22:00:00-04:00")).toBe(absoluteTime(utc));
});

describe("operator calendar boundaries", () => {
	it("starts at Los Angeles midnight even after midnight in Europe", () => {
		setOsFormattingPreferences({
			locale: null,
			timezone: "America/Los_Angeles",
		});
		const now = new Date("2026-08-06T02:00:00Z");
		const start = startOfToday(now);
		expect(start).toBe("2026-08-05T07:00:00.000Z");
		expect(dayHeading(start, now)).toBe("Today");
		expect(startOfTomorrow(now)).toBe("2026-08-06T07:00:00.000Z");
	});

	it("bounds a 23-hour day when Los Angeles moves its clocks forward", () => {
		setOsFormattingPreferences({
			locale: null,
			timezone: "America/Los_Angeles",
		});
		const now = new Date("2026-03-09T07:30:00+01:00");
		expect(startOfToday(now)).toBe("2026-03-08T08:00:00.000Z");
		expect(startOfTomorrow(now)).toBe("2026-03-09T07:00:00.000Z");
	});

	it("starts at the first local instant when midnight is skipped", () => {
		setOsFormattingPreferences({ locale: null, timezone: "America/Sao_Paulo" });
		const now = new Date("2018-11-04T12:00:00Z");
		expect(startOfToday(now)).toBe("2018-11-04T03:00:00.000Z");
	});

	it("chooses the earlier instant when local midnight occurs twice", () => {
		setOsFormattingPreferences({ locale: null, timezone: "America/St_Johns" });
		const now = new Date("2006-10-29T12:00:00Z");
		expect(startOfToday(now)).toBe("2006-10-29T02:30:00.000Z");
	});

	it("falls back to the browser calendar when no time zone is saved", () => {
		const now = new Date(2026, 7, 6, 1);
		expect(startOfToday(now)).toBe(new Date(2026, 7, 6).toISOString());
		expect(startOfTomorrow(now)).toBe(new Date(2026, 7, 7).toISOString());
	});
});
