import type { RoutingTier } from "../schemas/runner-routing";

export function taskDifficulty(work: {
	risk?: string;
	size?: string;
	complexity?: string;
	tags?: readonly string[];
}): RoutingTier {
	if (
		work.risk === "high" ||
		work.risk === "critical" ||
		work.size === "large" ||
		["hard", "complex", "high"].includes(work.complexity ?? "") ||
		work.tags?.some((tag) =>
			[
				"security",
				"migration",
				"migrations",
				"data-loss",
				"multi-area",
			].includes(tag),
		)
	)
		return "hard";
	if (
		["mechanical", "simple", "routine"].includes(work.complexity ?? "") ||
		work.size === "small" ||
		work.tags?.some((tag) =>
			["mechanical", "formatting", "docs", "wording", "triage"].includes(tag),
		)
	)
		return "mechanical";
	return "general";
}
