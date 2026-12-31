import { describe, expect, it } from "vite-plus/test";
import { reminderDate } from "./reminder";

describe("contract reminder date", () => {
	it.each([
		["2028-04-30", "2028-02-29"],
		["2027-04-30", "2027-02-28"],
		["2027-01-31", "2026-11-30"],
		["2027-02-29", null],
		["03/04/2027", null],
	])("maps notice %s to %s", (notice, reminder) => {
		expect(reminderDate(notice)).toBe(reminder);
	});
});
