import { describe, expect, it } from "vite-plus/test";
import type { TaskFeatures } from "../schemas/task-features";
import { featureEvidence } from "./task-features";
import {
	pickRoute,
	type ScoringChoice,
	type ScoringOutcome,
} from "./routing-score";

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

/** Historical results per task features: codex is strong on hard API work, claude on small docs. */
const history: Array<{ features: TaskFeatures; rows: ScoringOutcome[] }> = [
	{
		features: hardApi,
		rows: [
			{
				tool: "codex",
				model: null,
				effort: null,
				attempts: 10,
				successes: 9,
				costMicros: 0,
				pricedAttempts: 0,
			},
			{
				tool: "claude-code",
				model: null,
				effort: null,
				attempts: 10,
				successes: 2,
				costMicros: 0,
				pricedAttempts: 0,
			},
		],
	},
	{
		features: smallDocs,
		rows: [
			{
				tool: "codex",
				model: null,
				effort: null,
				attempts: 10,
				successes: 2,
				costMicros: 0,
				pricedAttempts: 0,
			},
			{
				tool: "claude-code",
				model: null,
				effort: null,
				attempts: 10,
				successes: 9,
				costMicros: 0,
				pricedAttempts: 0,
			},
		],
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
			matched: [
				{
					tool: "codex",
					model: null,
					effort: null,
					attempts: 3,
					successes: 3,
					costMicros: 0,
					pricedAttempts: 0,
				},
			],
		});
		expect(thin.basis).toBe("all-outcomes");
		expect(thin.outcomes).toBe(allOutcomes);
	});
});
