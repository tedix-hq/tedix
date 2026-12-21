import { describe, expect, it } from "vite-plus/test";
import type { TaskFeatures } from "../schemas/task-features";
import { featureEvidence } from "./task-features";
import { pickRoute } from "./routing-score";
import type { ScoringChoice, ScoringOutcome } from "./routing-score-types";

const hardApi: TaskFeatures = {
	difficulty: "hard",
	area: "api",
	size: "large",
};
const smallDocs: TaskFeatures = {
	difficulty: "mechanical",
	area: "other",
	size: "small",
};

const menu: ScoringChoice[] = [
	{ key: "codex", tool: "codex", model: null, effort: null },
	{ key: "claude", tool: "claude-code", model: null, effort: null },
];

function row(
	tool: string,
	attempts: number,
	successes: number,
): ScoringOutcome {
	return {
		tool,
		model: null,
		effort: null,
		attempts,
		successes,
		weightedAttempts: attempts,
		weightedSuccesses: successes,
		costMicros: 0,
		pricedAttempts: 0,
	};
}

const apiResults = [row("codex", 10, 9), row("claude-code", 10, 2)];
const docsResults = [
	row("codex", 10, 2),
	{
		...row("claude-code", 10, 8),
		verifiedSuccesses: 5,
		selfReportedSuccesses: 3,
	},
];
const all = [...apiResults, ...docsResults];
const routing = { choices: menu, seed: "work-1", providers: {}, now: 0 };

describe("task features as routing evidence", () => {
	it("the same menu picks a different route when the task features differ", () => {
		const hard = featureEvidence({
			features: hardApi,
			all,
			matched: apiResults,
		});
		const docs = featureEvidence({
			features: smallDocs,
			all,
			matched: docsResults,
		});
		expect(hard.basis).toBe("features");
		expect(pickRoute({ ...routing, outcomes: hard.outcomes }).chosen).toBe(
			"codex",
		);
		const score = pickRoute({ ...routing, outcomes: docs.outcomes });
		expect(score.chosen).toBe("claude");
		expect(
			score.choices.find((choice) => choice.key === "claude"),
		).toMatchObject({
			verifiedSuccesses: 5,
			selfReportedSuccesses: 3,
		});
	});

	it("scores on every result when the task has no features", () => {
		const evidence = featureEvidence({ features: null, all });
		expect(evidence.basis).toBe("no-features");
		expect(evidence.outcomes).toEqual(all);
	});

	it("falls back to every result when the matching results are too few", () => {
		const thin = featureEvidence({
			features: hardApi,
			all,
			matched: [row("codex", 4, 4)],
		});
		expect(thin.basis).toBe("all-outcomes");
		expect(thin.outcomes).toEqual(all);
	});

	it("a calibration offset moves the route's estimate and can change the pick", () => {
		const plain = pickRoute({ ...routing, outcomes: apiResults });
		const calibrated = pickRoute({
			...routing,
			outcomes: apiResults,
			calibration: new Map([
				["codex", -0.6],
				["claude-code", 0.04],
			]),
		});
		const claude = calibrated.choices.find(
			(choice) => choice.key === "claude",
		)!;
		const plainClaude = plain.choices.find(
			(choice) => choice.key === "claude",
		)!;
		expect(claude.uncalibratedSuccess).toBe(plainClaude.expectedSuccess);
		expect(claude.calibrationOffset).toBe(0.04);
		expect(claude.expectedSuccess).toBeCloseTo(
			plainClaude.expectedSuccess! + 0.04,
			10,
		);
		expect(calibrated.chosen).toBe("claude");
	});
});
