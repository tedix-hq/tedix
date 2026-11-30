import type {
	ResolvedRoutingMode,
	RoutingMode,
	RoutingModeSource,
} from "../schemas/routing-mode";
import { DEFAULT_ECONOMY_SUCCESS_FLOOR } from "../schemas/routing-mode";

export const ROUTING_MODE_LABELS: Record<RoutingMode, string> = {
	adaptive: "Adaptive",
	quality: "Quality",
	economy: "Economy",
};

export const ROUTING_MODE_DESCRIPTIONS: Record<RoutingMode, string> = {
	adaptive:
		"Balance quality and cost from measured outcomes: among agents that succeed about as often, pick the cheaper one.",
	quality:
		"Prefer the strongest agent, model and effort that succeeds, whatever it costs.",
	economy:
		"Pick the cheapest setting whose success rate stays above the floor.",
};

/** Agents within this many points of the best success rate count as equally good in Adaptive. */
export const ADAPTIVE_SUCCESS_MARGIN = 0.05;
/** Fewer settled Attempts than this is not a measurement. */
export const ROUTING_MIN_ATTEMPTS = 5;

/**
 * The narrowest pin wins: a Work Item pin, then its project's, then the
 * organization's mode, then Adaptive.
 */
export function resolveRoutingMode(settings: {
	organization?: { mode: RoutingMode; economySuccessFloor: number | null };
	project?: RoutingMode;
	workItem?: RoutingMode;
}): ResolvedRoutingMode {
	const economySuccessFloor =
		settings.organization?.economySuccessFloor ?? DEFAULT_ECONOMY_SUCCESS_FLOOR;
	const [mode, source]: [RoutingMode, RoutingModeSource] = settings.workItem
		? [settings.workItem, "work_item"]
		: settings.project
			? [settings.project, "project"]
			: settings.organization
				? [settings.organization.mode, "organization"]
				: ["adaptive", "default"];
	return { mode, source, economySuccessFloor };
}

/** The sentence Clef reads about the mode, appended to its question. */
export function routingModeInstruction(resolved: ResolvedRoutingMode): string {
	const floor = Math.round(resolved.economySuccessFloor * 100);
	switch (resolved.mode) {
		case "quality":
			return "Routing mode Quality: prefer the agent and model with the highest measured success on similar work; cost only breaks ties.";
		case "economy":
			return `Routing mode Economy: prefer the agent with the lowest cost per success whose measured success rate is at least ${floor}%; if no agent is known to reach ${floor}%, prefer the most successful.`;
		default:
			return "Routing mode Adaptive: balance success and cost; among agents with similar measured success, prefer the one with the lower cost per success.";
	}
}

export interface RoutingCandidate {
	/** What is being chosen: an agent, an agent and model, or a model and effort. */
	key: string;
	attempts: number;
	successRate: number | null;
	costPerSuccessUsd: number | null;
}

export interface RoutingModePick {
	key: string;
	reason: string;
}

const percent = (rate: number) => `${Math.round(rate * 100)}%`;
const usd = (value: number | null) =>
	value === null ? "unknown cost" : `$${value.toFixed(2)} per success`;
const cheapest = (candidates: RoutingCandidate[]) =>
	[...candidates].sort(
		(a, b) =>
			(a.costPerSuccessUsd ?? Infinity) - (b.costPerSuccessUsd ?? Infinity) ||
			(b.successRate ?? 0) - (a.successRate ?? 0),
	)[0];

/**
 * The measured choice a routing mode makes among candidates, for the nightly
 * retune and any other deterministic consumer. Only candidates with at least
 * {@link ROUTING_MIN_ATTEMPTS} settled Attempts and a known success rate are
 * measured; null when none is.
 */
export function pickByRoutingMode(
	candidates: readonly RoutingCandidate[],
	resolved: Pick<ResolvedRoutingMode, "mode" | "economySuccessFloor">,
): RoutingModePick | null {
	const measured = candidates.filter(
		(candidate) =>
			candidate.attempts >= ROUTING_MIN_ATTEMPTS &&
			candidate.successRate !== null,
	);
	if (!measured.length) return null;
	const strongest = [...measured].sort(
		(a, b) =>
			b.successRate! - a.successRate! ||
			(a.costPerSuccessUsd ?? Infinity) - (b.costPerSuccessUsd ?? Infinity),
	)[0]!;
	const best = strongest.successRate!;
	if (resolved.mode === "quality")
		return {
			key: strongest.key,
			reason: `Quality: highest measured success (${percent(best)}, ${usd(strongest.costPerSuccessUsd)}).`,
		};
	if (resolved.mode === "economy") {
		const floor = resolved.economySuccessFloor;
		const pick = cheapest(
			measured.filter((candidate) => candidate.successRate! >= floor),
		);
		return pick
			? {
					key: pick.key,
					reason: `Economy: cheapest at or above the ${percent(floor)} floor (${percent(pick.successRate!)}, ${usd(pick.costPerSuccessUsd)}).`,
				}
			: {
					key: strongest.key,
					reason: `Economy: nothing reaches the ${percent(floor)} floor, so the most successful (${percent(best)}, ${usd(strongest.costPerSuccessUsd)}).`,
				};
	}
	const pick = cheapest(
		measured.filter(
			(candidate) => candidate.successRate! >= best - ADAPTIVE_SUCCESS_MARGIN,
		),
	)!;
	return {
		key: pick.key,
		reason: `Adaptive: cheapest within ${percent(ADAPTIVE_SUCCESS_MARGIN)} of the best success rate (${percent(pick.successRate!)} vs ${percent(best)}, ${usd(pick.costPerSuccessUsd)}).`,
	};
}
