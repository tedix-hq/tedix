import { describe, expect, it } from "vite-plus/test";
import {
	computeReferenceClassEstimate,
	medianOf,
	type ReferenceClassEpisode,
} from "./reference-class";

function episode(
	overrides: Partial<ReferenceClassEpisode> = {},
): ReferenceClassEpisode {
	return {
		outcomeStatus: "success",
		durationMs: 1000,
		toolCallCount: 4,
		...overrides,
	};
}

describe("medianOf", () => {
	it("computes an odd-length median without mutation", () => {
		const values = [5, 1, 3];
		expect(medianOf(values)).toBe(3);
		expect(values).toEqual([5, 1, 3]);
	});
});

describe("computeReferenceClassEstimate", () => {
	const base = { taskType: "skill:demo", windowDays: 30, since: "2026-06-16" };

	it("summarizes the distribution of synthetic episodes", () => {
		const estimate = computeReferenceClassEstimate({
			...base,
			episodes: [
				episode({ durationMs: 1000, toolCallCount: 3 }),
				episode({ durationMs: 2000, toolCallCount: 4 }),
				episode({ durationMs: 3000, toolCallCount: 5 }),
				episode({ durationMs: 4000, toolCallCount: 6 }),
				episode({
					durationMs: 10000,
					toolCallCount: 12,
					outcomeStatus: "failure",
				}),
			],
		});
		expect(estimate.taskType).toBe("skill:demo");
		expect(estimate.episodeCount).toBe(5);
		expect(estimate.successRate).toBe(0.8);
		expect(estimate.durationMs).toEqual({
			median: 3000,
			p80: 4000,
			samples: 5,
		});
		expect(estimate.toolCallCount).toEqual({
			median: 5,
			p80: 6,
			samples: 5,
		});
		expect(estimate.verdict).toBe("reference_class");
	});

	it("excludes null durations from the duration metric but not the class", () => {
		const estimate = computeReferenceClassEstimate({
			...base,
			episodes: [
				episode({ durationMs: null }),
				episode({ durationMs: 4000 }),
				episode({ durationMs: 6001 }),
			],
		});
		expect(estimate.episodeCount).toBe(3);
		expect(estimate.durationMs).toEqual({
			median: 5000.5,
			p80: 6001,
			samples: 2,
		});
		expect(estimate.toolCallCount.samples).toBe(3);
	});

	it("returns insufficient_data verdict below the episode floor", () => {
		const estimate = computeReferenceClassEstimate({
			...base,
			episodes: [episode(), episode()],
		});
		expect(estimate.verdict).toBe("insufficient_data");
		expect(estimate.trend).toBe("insufficient_data");
		// The partial distribution is still reported for transparency.
		expect(estimate.episodeCount).toBe(2);
		expect(estimate.durationMs.median).toBe(1000);
	});

	it("handles an empty reference class", () => {
		const estimate = computeReferenceClassEstimate({ ...base, episodes: [] });
		expect(estimate.episodeCount).toBe(0);
		expect(estimate.successRate).toBe(0);
		expect(estimate.durationMs).toEqual({
			median: null,
			p80: null,
			samples: 0,
		});
		expect(estimate.toolCallCount).toEqual({
			median: null,
			p80: null,
			samples: 0,
		});
		expect(estimate.verdict).toBe("insufficient_data");
	});

	it("flags a regressing trend when recent durations blow past baseline", () => {
		const estimate = computeReferenceClassEstimate({
			...base,
			episodes: [
				episode({ durationMs: 1000 }),
				episode({ durationMs: 1100 }),
				episode({ durationMs: 2000 }),
				episode({ durationMs: 2200 }),
			],
		});
		expect(estimate.trend).toBe("regressing");
	});

	it("flags a regressing trend on a success-rate drop", () => {
		const estimate = computeReferenceClassEstimate({
			...base,
			episodes: [
				episode(),
				episode(),
				episode({ outcomeStatus: "failure" }),
				episode({ outcomeStatus: "failure" }),
			],
		});
		expect(estimate.trend).toBe("regressing");
	});

	it("flags an improving trend when recent durations shrink", () => {
		const estimate = computeReferenceClassEstimate({
			...base,
			episodes: [
				episode({ durationMs: 2000 }),
				episode({ durationMs: 2200 }),
				episode({ durationMs: 1000 }),
				episode({ durationMs: 1100 }),
			],
		});
		expect(estimate.trend).toBe("improving");
	});

	it("reports flat when neither threshold fires", () => {
		const estimate = computeReferenceClassEstimate({
			...base,
			episodes: [
				episode({ durationMs: 1000 }),
				episode({ durationMs: 1050 }),
				episode({ durationMs: 1000 }),
				episode({ durationMs: 1080 }),
			],
		});
		expect(estimate.trend).toBe("flat");
	});
});
