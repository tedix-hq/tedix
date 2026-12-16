import { describe, expect, it } from "vite-plus/test";
import { nextSkillScheduleFireAt } from "./cron-schedule";

describe("nextSkillScheduleFireAt local slots", () => {
	const runsAt = { timeZone: "America/New_York", times: ["01:30"] };

	it("fires once when daylight saving ends", () => {
		expect(
			nextSkillScheduleFireAt("0 * * * *", "2026-11-01T05:30:00Z", runsAt),
		).toBe("2026-11-02T06:30:00.000Z");
	});

	it("still fires the first occurrence on the fall-back night", () => {
		expect(
			nextSkillScheduleFireAt("0 * * * *", "2026-11-01T04:00:00Z", runsAt),
		).toBe("2026-11-01T05:30:00.000Z");
	});
});
