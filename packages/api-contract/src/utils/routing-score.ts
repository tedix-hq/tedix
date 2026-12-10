import { isT3Executor, currentExecutorName } from "./legacy-executor-name";
import type * as z from "zod";
import {
	offeredRouteIdentity,
	type RouteIdentity,
	routeIdentity,
	t3RouteRecorded,
} from "./routing-route";
import type { RunnerProviders } from "../schemas/runner-policy";
import type {
	RoutingScoreSchema,
	ScoredRoutingChoiceSchema,
} from "../schemas/routing-mode";
import type { RoutingProfile } from "../schemas/routing-profile";
import {
	DEFAULT_ROUTING_PROFILE,
	routeEnabled,
	routeRefMatches,
} from "./routing-profile";

/** A route needs this many results on this kind of Work to be compared by the measured picker. */
export const MIN_ROUTE_RESULTS = 5;

/** One runnable tool, provider, model and effort, as the picker sees it. */
export interface ScoringChoice {
	key: string;
	tool: string;
	model: string | null;
	effort: string | null;
	/** The runner's provider key for this route ("opencode/azure", "codex"). */
	provider?: string | null;
	/** Configured or plan-derived per-Attempt USD cost used when outcomes lack settled spend. */
	unitCost?: number | null;
}

/** Recorded results for one tool, model and effort on a kind of Work. */
export interface ScoringOutcome {
	tool: string | null;
	model: string | null;
	effort: string | null;
	/**
	 * The provider key the runner recorded ("opencode-team/azure"). It keeps
	 * two provider instances serving the same model apart; older Attempts
	 * record none and count for any provider of their model.
	 */
	provider?: string | null;
	attempts: number;
	/** Succeeded or landed without verification, and not reworked later. */
	successes: number;
	/** Reported spend over all Attempts, in micro-USD. */
	costMicros: number;
	/** Attempts whose spend was reported. */
	pricedAttempts: number;
}

type RouteSettings = Pick<
	ScoringOutcome,
	"tool" | "model" | "effort" | "provider"
>;

export type ScoredChoice = z.infer<typeof ScoredRoutingChoiceSchema>;

export type RoutingScore = z.infer<typeof RoutingScoreSchema>;

const effortOf = (settings: Pick<RouteSettings, "effort">) =>
	settings.effort ?? "model-default";

const percent = (value: number) => `${Math.round(value * 100)}%`;

export const routeLabel = (
	route: Pick<ScoringChoice, "tool" | "model" | "effort">,
) => [route.tool, route.model, route.effort].filter(Boolean).join(" ");

/** "82% of 40 similar results", or that the route has none yet. */
export function describeRouteResults(
	choice: Pick<ScoredChoice, "attempts" | "successRate">,
) {
	return choice.attempts && typeof choice.successRate === "number"
		? `${percent(choice.successRate)} of ${choice.attempts} similar results`
		: "no similar results yet";
}

/**
 * Pick the route with the best measured success rate among the routes that
 * can run now. Only routes with at least MIN_ROUTE_RESULTS results on this
 * kind of Work are compared, and the cheaper route wins a tie. While no
 * route has that many, the profile's default route runs, or the first
 * offered route when no default route can run. Every pick has one reason.
 *
 * A route's results are its organization-wide outcomes on the same harness,
 * provider, model and effort, from every runner. An outcome whose provider
 * is unknown (older Attempts) counts for every provider of that model. A
 * recorded t3 prefix is matched against the shapes the offered
 * route is recorded in, never guessed as an instance or a provider.
 */
export function pickRoute(input: {
	/** Routes that can run now, in the runner's order. */
	choices: readonly ScoringChoice[];
	/** Results on this kind of Work. */
	outcomes: readonly ScoringOutcome[];
	profile?: RoutingProfile;
	/** The organization's providers, which say how a route's provider is named. */
	providers: RunnerProviders;
}): RoutingScore {
	const profile = input.profile ?? DEFAULT_ROUTING_PROFILE;
	const identities = new Map<object, RouteIdentity>(
		input.choices.map((choice) => [
			choice,
			offeredRouteIdentity(choice, input.providers),
		]),
	);
	const identityOf = (settings: RouteSettings) => {
		let identity = identities.get(settings);
		if (!identity) {
			identity = routeIdentity(settings, input.providers);
			identities.set(settings, identity);
		}
		return identity;
	};
	const same = (row: RouteSettings, choice: ScoringChoice) => {
		const sameTool =
			row.tool !== null &&
			currentExecutorName(row.tool) === currentExecutorName(choice.tool);
		if (choice.model === null) return sameTool;
		if (!sameTool || effortOf(row) !== effortOf(choice)) return false;
		if (isT3Executor(choice.tool) && row.model)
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
	const runnable = input.choices.filter((choice) =>
		routeEnabled(profile, choice),
	);
	const choices: ScoredChoice[] = runnable.map((choice) => {
		let attempts = 0;
		let successes = 0;
		let costMicros = 0;
		let pricedAttempts = 0;
		for (const row of input.outcomes) {
			if (!same(row, choice)) continue;
			attempts += row.attempts;
			successes += row.successes;
			costMicros += row.costMicros;
			pricedAttempts += row.pricedAttempts;
		}
		const unitCost =
			typeof choice.unitCost === "number" &&
			Number.isFinite(choice.unitCost) &&
			choice.unitCost >= 0
				? choice.unitCost
				: null;
		return {
			key: choice.key,
			tool: choice.tool,
			model: choice.model,
			effort: choice.effort,
			route: identityOf(choice),
			attempts,
			successes,
			successRate: attempts ? successes / attempts : null,
			expectedCostUsd: pricedAttempts
				? costMicros / pricedAttempts / 1_000_000
				: unitCost,
			costSource: pricedAttempts ? "measured" : "none",
			measured: attempts >= MIN_ROUTE_RESULTS,
		};
	});
	if (!choices.length)
		return {
			chosen: null,
			fallback: "no_route",
			choices,
			summary: input.choices.length
				? "No route can run now: the routing profile switches off every offered route."
				: "No route can run now.",
		};
	const cost = (choice: ScoredChoice) =>
		choice.expectedCostUsd ?? Number.POSITIVE_INFINITY;
	const best = choices
		.filter((choice) => choice.measured)
		.sort(
			(a, b) =>
				b.successRate! - a.successRate! ||
				cost(a) - cost(b) ||
				b.attempts - a.attempts,
		)[0];
	if (best)
		return {
			basis: "best_measured",
			chosen: best.key,
			fallback: null,
			choices,
			summary: `best measured: ${routeLabel(best)}, ${describeRouteResults(best)}`,
		};
	const fallback = profile.defaultRoute;
	const configured = fallback
		? choices.find((choice) => routeRefMatches(fallback, choice))
		: undefined;
	const pick = configured ?? choices[0]!;
	const thin = `fewer than ${MIN_ROUTE_RESULTS} results on every route`;
	const note = configured
		? ""
		: fallback
			? ` (first offered route; ${routeLabel(fallback)} cannot run now)`
			: " (first offered route; no default route set)";
	return {
		basis: "default_route",
		chosen: pick.key,
		fallback: null,
		choices,
		summary: `default route: ${routeLabel(pick)}${note}, ${thin}`,
	};
}
