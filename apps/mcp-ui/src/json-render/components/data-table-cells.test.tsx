import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { formatCell } from "./data-table-cells";

const column = { field: "due", header: "Due", format: "date" } as const;

function shownDate(value: string, timeZone: string) {
	vi.stubEnv("TZ", timeZone);
	return formatCell(value, column);
}

function localized(year: number, month: number, day: number) {
	return new Date(year, month - 1, day).toLocaleDateString();
}

afterEach(() => vi.unstubAllEnvs());

describe("date cells", () => {
	it.each(["America/Los_Angeles", "Europe/Berlin"])(
		"shows a calendar date on the supplied day in %s",
		(timeZone) => {
			expect(shownDate("2026-03-01", timeZone)).toBe(localized(2026, 3, 1));
		},
	);

	it("shows an instant near midnight on the viewer's local day", () => {
		const instant = "2026-03-01T23:30:00Z";
		expect(shownDate(instant, "America/Los_Angeles")).toBe(
			localized(2026, 3, 1),
		);
		expect(shownDate(instant, "Europe/Berlin")).toBe(localized(2026, 3, 2));
	});
});
