import type { AggregatedMcpSurface } from "./aggregate-types";

export function mergeAggregateResults(
	results: AggregatedMcpSurface[],
): AggregatedMcpSurface {
	return {
		tools: results.flatMap((result) => result.tools),
		resources: results.flatMap((result) => result.resources),
		resourceTemplates: results.flatMap((result) => result.resourceTemplates),
		prompts: results.flatMap((result) => result.prompts),
		degraded: results.some((result) => result.degraded),
		toolScopes: Object.assign(
			{},
			...results.map(
				(result) =>
					(result as { toolScopes?: Record<string, string[]> }).toolScopes ??
					{},
			),
		) as Record<string, string[]>,
	};
}
