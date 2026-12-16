import { describe, expect, it } from "vite-plus/test";
import { nextSkillScheduleFireAt } from "./cron-schedule";

describe("nextSkillScheduleFireAt local slots", () => {
	const runsAt = { timeZone: "America/New_York", times: ["01:30"] };

	it("fires once when daylight saving ends", () => {
		expect(
			nextSkillScheduleFireAt("0 * * * *", "2026-11-01T05:30:00Z", runsAt),
		).toBe("2026-11-02T06:30:00.000Z");
	});

	it("fires a slot inside the spring-forward gap at the first valid minute", () => {
		const next = nextSkillScheduleFireAt("0 * * * *", "2026-03-08T05:00:00Z", {
			timeZone: "America/New_York",
			times: ["02:30"],
		});
		expect(next).toBe("2026-03-08T07:00:00.000Z");
		expect(
			new Date(next).toLocaleString("en-GB", {
				timeZone: "America/New_York",
				day: "numeric",
				month: "numeric",
				hour: "2-digit",
				minute: "2-digit",
				hourCycle: "h23",
			}),
		).toBe("08/03, 03:00");
	});

	it("still fires the first occurrence on the fall-back night", () => {
		expect(
			nextSkillScheduleFireAt("0 * * * *", "2026-11-01T04:00:00Z", runsAt),
		).toBe("2026-11-01T05:30:00.000Z");
	});
});
