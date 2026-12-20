import type { RunnerProviders } from "../schemas/runner-policy";
import { effortOf, routeLabel } from "./routing-allowance";
import {
	MAX_POSITIVE_CALIBRATION_OFFSET,
	randomStream,
	samplePosterior,
	successPosterior,
} from "./routing-estimate";
import {
	offeredRouteIdentity,
	type RouteIdentity,
	routeIdentity,
	t3RouteRecorded,
	vendorModelName,
} from "./routing-route";
import type {
	ExcludedFailures,
	ScoredChoice,
	ScoringChoice,
	ScoringOutcome,
} from "./routing-score-types";

type RouteSettings = Pick<
	ScoringOutcome,
	"tool" | "model" | "effort" | "provider"
>;

function modelFamily(model: string | null) {
	// gpt-6.3-astra → gpt-astra, us.anthropic.claude-opus-5-5 → claude-opus.
	return model
		? vendorModelName(model.toLowerCase()).replace(
				/[-_.:]v?\d+(?=[-_.:]|$)/g,
				"",
			)
		: "";
}

const emptyPool = () => ({
	attempts: 0,
	weightedAttempts: 0,
	weightedSuccesses: 0,
});

function addOutcome(pool: ReturnType<typeof emptyPool>, row: ScoringOutcome) {
	pool.attempts += row.attempts;
	pool.weightedAttempts += row.weightedAttempts;
	pool.weightedSuccesses += row.weightedSuccesses;
}

export function createRouteScorer(input: {
	choices: readonly ScoringChoice[];
	outcomes: readonly ScoringOutcome[];
	costOutcomes?: readonly ScoringOutcome[];
	providers: RunnerProviders;
	seed: string;
	calibration?: ReadonlyMap<string, number>;
}) {
	const { choices, outcomes, costOutcomes, providers, seed, calibration } =
		input;
	const identities = new Map<object, RouteIdentity>(
		choices.map((choice) => [choice, offeredRouteIdentity(choice, providers)]),
	);
	const identityOf = (settings: RouteSettings) => {
		let identity = identities.get(settings);
		if (!identity) {
			identity = routeIdentity(settings, providers);
			identities.set(settings, identity);
		}
		return identity;
	};
	const sameRoute = (row: RouteSettings, choice: ScoringChoice) => {
		const sameTool = row.tool !== null && row.tool === choice.tool;
		if (choice.model === null) return sameTool;
		if (!sameTool || effortOf(row) !== effortOf(choice)) return false;
		if (choice.tool === "t3" && row.model)
			return t3RouteRecorded(
				{ model: choice.model, provider: choice.provider },
				row.model,
				row.provider,
			);
		if (row.provider && choice.provider && row.provider !== choice.provider)
			return false;
		const offered = identityOf(choice);
		const past = identityOf(row);
		return (
			offered.model === past.model &&
			(offered.provider === past.provider ||
				offered.provider === null ||
				past.provider === null)
		);
	};
	const all = emptyPool();
	const families = new Map<string, typeof all>();
	for (const row of outcomes) {
		addOutcome(all, row);
		const family = modelFamily(row.model);
		if (!family || !row.attempts) continue;
		const pool = families.get(family) ?? emptyPool();
		addOutcome(pool, row);
		families.set(family, pool);
	}

	function score(choice: ScoringChoice) {
		const route = emptyPool();
		let successes = 0;
		let verifiedSuccesses = 0;
		let selfReportedSuccesses = 0;
		let costMicros = 0;
		let pricedAttempts = 0;
		const excluded: ExcludedFailures = {
			dispatch: 0,
			infrastructure: 0,
			unknown: 0,
		};
		for (const row of outcomes) {
			if (!sameRoute(row, choice)) continue;
			addOutcome(route, row);
			successes += row.successes;
			verifiedSuccesses += row.verifiedSuccesses ?? row.successes;
			selfReportedSuccesses += row.selfReportedSuccesses ?? 0;
			costMicros += row.costMicros;
			pricedAttempts += row.pricedAttempts;
			for (const key of ["dispatch", "infrastructure", "unknown"] as const)
				excluded[key] += row.excludedFailures?.[key] ?? 0;
		}
		const ownPricedAttempts = pricedAttempts;
		let wallTimeMs = 0;
		let timedAttempts = 0;
		for (const row of outcomes)
			if (row.timedAttempts && sameRoute(row, choice)) {
				wallTimeMs += row.wallTimeMs ?? 0;
				timedAttempts += row.timedAttempts;
			}
		const excludedCount =
			excluded.dispatch + excluded.infrastructure + excluded.unknown;
		if (!pricedAttempts && costOutcomes !== outcomes) {
			for (const row of costOutcomes ?? []) {
				if (!row.pricedAttempts || !sameRoute(row, choice)) continue;
				costMicros += row.costMicros;
				pricedAttempts += row.pricedAttempts;
			}
		}
		if (!timedAttempts && costOutcomes !== outcomes)
			for (const row of costOutcomes ?? [])
				if (row.timedAttempts && sameRoute(row, choice)) {
					wallTimeMs += row.wallTimeMs ?? 0;
					timedAttempts += row.timedAttempts;
				}
		const unitCost =
			typeof choice.unitCost === "number" &&
			Number.isFinite(choice.unitCost) &&
			choice.unitCost >= 0
				? choice.unitCost
				: null;
		const family = families.get(modelFamily(choice.model));
		const { attempts } = route;
		const offset = Math.min(
			calibration?.get(routeLabel(choice)) ?? 0,
			MAX_POSITIVE_CALIBRATION_OFFSET,
		);
		const { alpha, beta, estimate, expectedSuccess } = successPosterior(
			family ?? all,
			route,
			offset,
		);
		const expectedCostUsd = pricedAttempts
			? costMicros / pricedAttempts / 1_000_000
			: unitCost;
		// Estimate the extra starts needed per delivery without attributing
		// lost leases or dispatch failures to model quality. Smooth small samples.
		const deliveryFactor = (attempts + 5) / (attempts + excludedCount + 5);
		const scored = {
			key: choice.key,
			tool: choice.tool,
			model: choice.model,
			effort: choice.effort,
			route: identityOf(choice),
			attempts,
			successes,
			verifiedSuccesses,
			selfReportedSuccesses,
			successRate: attempts ? successes / attempts : null,
			...(excludedCount > 0 && {
				rawSuccessRate: successes / (attempts + excludedCount),
				excludedFailures: excluded,
			}),
			expectedSuccess,
			...(expectedSuccess !== estimate && {
				uncalibratedSuccess: estimate,
				calibrationOffset: offset,
			}),
			evidenceLevel: attempts
				? "route"
				: family
					? "family"
					: all.attempts
						? "all"
						: "none",
			expectedCostUsd,
			// Failed runs are in the per-run mean; dividing by the success
			// estimate counts the retries a landing takes.
			expectedCostPerLandedUsd:
				expectedCostUsd === null
					? null
					: expectedCostUsd / (expectedSuccess * deliveryFactor),
			pricedAttempts: ownPricedAttempts,
			...(expectedCostUsd === null && {
				costUnknownReason: attempts ? "unpriced_results" : "no_results",
			}),
			...(choice.costBasis && { costBasis: choice.costBasis }),
			costSource: pricedAttempts ? "measured" : "none",
			expectedDurationMs: timedAttempts
				? Math.round(wallTimeMs / timedAttempts)
				: null,
			measured: attempts > 0,
		} satisfies ScoredChoice;
		// Key the stream by route so filtering or reordering the menu cannot redraw it.
		const draw = samplePosterior(
			alpha,
			beta,
			randomStream(`${seed}:route:${choice.key}`),
		);
		return { scored, draw, familyAttempts: family?.attempts ?? 0 };
	}

	return { allAttempts: all.attempts, score };
}
