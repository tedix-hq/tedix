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

/** Historical results per task features: codex is strong on hard API work, claude on small docs. */
const history: Array<{ features: TaskFeatures; rows: ScoringOutcome[] }> = [
	{
		features: hardApi,
		rows: [row("codex", 10, 9), row("claude-code", 10, 2)],
	},
	{
		features: smallDocs,
		rows: [row("codex", 10, 2), row("claude-code", 10, 9)],
	},
];

const allOutcomes = history.flatMap(({ rows }) => rows);

function matchedFor(features: TaskFeatures) {
	return history
		.filter(
			({ features: recorded }) =>
				JSON.stringify(recorded) === JSON.stringify(features),
		)
		.flatMap(({ rows }) => rows);
}

function pickFor(features: TaskFeatures | null) {
	const evidence = featureEvidence({
		features,
		all: allOutcomes,
		matched: features ? matchedFor(features) : undefined,
	});
	const score = pickRoute({
		choices: menu,
		outcomes: evidence.outcomes,
		seed: "work-1",
		providers: {},
		now: 0,
	});
	return { evidence, score };
}

describe("task features as routing evidence", () => {
	it("the same menu picks a different route when the task features differ", () => {
		const hard = pickFor(hardApi);
		const docs = pickFor(smallDocs);
		expect(hard.evidence.basis).toBe("features");
		expect(docs.evidence.basis).toBe("features");
		expect(hard.score.chosen).toBe("codex");
		expect(docs.score.chosen).toBe("claude");
	});

	it("scores on every result when the task has no features", () => {
		const { evidence, score } = pickFor(null);
		expect(evidence.basis).toBe("no-features");
		expect(evidence.outcomes).toBe(allOutcomes);
		expect(score.chosen).not.toBeNull();
	});

	it("falls back to every result when the matching results are too few", () => {
		const thin = featureEvidence({
			features: hardApi,
			all: allOutcomes,
			matched: [row("codex", 3, 3)],
		});
		expect(thin.basis).toBe("all-outcomes");
		expect(thin.outcomes).toBe(allOutcomes);
	});

	it("the pick reason separates verified from self-reported successes", () => {
		const score = pickRoute({
			choices: [menu[1]!],
			outcomes: [
				{
					...row("claude-code", 10, 8),
					verifiedSuccesses: 5,
					selfReportedSuccesses: 3,
				},
			],
			seed: "work-1",
			providers: {},
			now: 0,
		});
		expect(score.summary).toContain(
			"10 own results (5 verified + 3 self-reported successes)",
		);
	});

	it("a calibration offset moves the route's estimate and can change the pick", () => {
		const outcomes = [row("codex", 10, 9), row("claude-code", 10, 2)];
		const plain = pickRoute({
			choices: menu,
			outcomes,
			seed: "work-1",
			providers: {},
			now: 0,
		});
		expect(plain.chosen).toBe("codex");
		const calibrated = pickRoute({
			choices: menu,
			outcomes,
			seed: "work-1",
			providers: {},
			now: 0,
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
		expect(calibrated.summary).toContain("calibrated +4 points");
	});
});
