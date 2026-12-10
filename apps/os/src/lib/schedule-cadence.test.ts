import { expect, it } from "vite-plus/test";
import { scheduleCadence } from "./schedule-cadence";

it("describes common cadences and falls back to the raw cron", () => {
	expect(scheduleCadence("0 9 * * 1-5")).toBe("Every weekday at 9:00 AM UTC");
	expect(scheduleCadence("*/15 * * * *")).toBe("Every 15 minutes");
	expect(scheduleCadence("0 9 1,15 6 *")).toBe("0 9 1,15 6 *");
	expect(scheduleCadence(null)).toBe("—");
});
