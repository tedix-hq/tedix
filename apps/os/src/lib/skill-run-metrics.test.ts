import { describe, expect, it } from "vite-plus/test";
import {
	METRIC_RANGES,
	metricRangeStart,
	skillRunMetrics,
} from "./skill-run-metrics";

describe("skillRunMetrics", () => {
	it.each(METRIC_RANGES)(
		"charts finished runs across the entire %s range",
		(range) => {
			const now = new Date(2026, 10, 2, 12, 30);
			const from = metricRangeStart(range, now);
			const before = new Date(Date.parse(from) - 1).toISOString();
			const after = new Date(now.getTime() + 1).toISOString();
			const defaults = { completedAt: null, trigger: null };
			const metrics = skillRunMetrics(
				[
					{ ...defaults, status: "completed", startedAt: before },
					{ ...defaults, status: "completed", startedAt: from },
					{ ...defaults, status: "failed", startedAt: from },
					{ ...defaults, status: "failed", startedAt: now.toISOString() },
					{ ...defaults, status: "failed", startedAt: after },
				],
				range,
				now,
			);
			const firstStart = new Date(from);
			if (range !== "24h") firstStart.setHours(0, 0, 0, 0);
			expect(metrics.buckets[0]).toEqual({
				start: firstStart.toISOString(),
				completed: 1,
				failed: 1,
			});
			expect(metrics.buckets.at(-1)?.failed).toBe(1);
			expect(metrics).toMatchObject({ runs: 3, completed: 1, failed: 2 });
			expect(
				metrics.buckets.reduce(
					(total, bucket) => total + bucket.completed + bucket.failed,
					0,
				),
			).toBe(metrics.completed + metrics.failed);
		},
	);
});
