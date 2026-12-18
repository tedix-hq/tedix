import { afterEach, expect, it } from "vite-plus/test";
import { setOsFormattingPreferences } from "@/lib/format";
import { relativeTime } from "@/lib/time";

const now = new Date("2026-08-15T12:00:00Z");
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

afterEach(() => setOsFormattingPreferences({ locale: null, timezone: null }));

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
