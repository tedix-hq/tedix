import { describe, expect, it } from "vite-plus/test";
import {
	nextSkillScheduleFireAt,
	skillScheduleRunsAtMostOnceDaily,
} from "./cron-schedule";

it("counts the actual daily slots, preferring local schedules over their UTC fallback", () => {
	expect(skillScheduleRunsAtMostOnceDaily("0 8 * * *")).toBe(true);
	expect(skillScheduleRunsAtMostOnceDaily("0 8 * * 1")).toBe(true);
	expect(skillScheduleRunsAtMostOnceDaily("0 8,18 * * 1")).toBe(false);
	expect(skillScheduleRunsAtMostOnceDaily("*/15 * * * *")).toBe(false);
	expect(
		skillScheduleRunsAtMostOnceDaily("0 * * * *", {
			timeZone: "America/New_York",
			times: ["08:00"],
		}),
	).toBe(true);
	expect(
		skillScheduleRunsAtMostOnceDaily("0 8 * * *", {
			timeZone: "America/New_York",
			times: ["08:00", "18:00"],
		}),
	).toBe(false);
});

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
	});

	it("still fires the first occurrence on the fall-back night", () => {
		expect(
			nextSkillScheduleFireAt("0 * * * *", "2026-11-01T04:00:00Z", runsAt),
		).toBe("2026-11-01T05:30:00.000Z");
	});
});
