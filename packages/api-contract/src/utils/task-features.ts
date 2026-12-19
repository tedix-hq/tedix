import type {
	TaskFeatureEvidence,
	TaskFeatures,
} from "../schemas/task-features";
import { MIN_ROUTE_RESULTS } from "./routing-estimate";

export function hasTaskFeature(features: TaskFeatures | null | undefined) {
	return Boolean(
		features && (features.difficulty || features.area || features.size),
	);
}

/**
 * The results a route is scored on. Matched results count only when the task
 * has features and they name at least `MIN_ROUTE_RESULTS` attempts, so a
 * thin match never outweighs the whole history. Otherwise every result for
 * this kind of Work is used, and the basis says why.
 */
export function featureEvidence<T extends { attempts: number }>(input: {
	features: TaskFeatures | null | undefined;
	all: readonly T[];
	matched?: readonly T[];
}): {
	outcomes: readonly T[];
	basis: TaskFeatureEvidence;
	reason: string;
} {
	if (!hasTaskFeature(input.features))
		return {
			outcomes: input.all,
			basis: "no-features",
			reason: "No task features; scored on every result for this kind of Work.",
		};
	const matchedAttempts = (input.matched ?? []).reduce(
		(sum, row) => sum + row.attempts,
		0,
	);
	if (matchedAttempts >= MIN_ROUTE_RESULTS)
		return {
			outcomes: input.matched!,
			basis: "features",
			reason: `Scored on ${matchedAttempts} results for tasks with the same task features.`,
		};
	return {
		outcomes: input.all,
		basis: "all-outcomes",
		reason: `Fewer than ${MIN_ROUTE_RESULTS} results match these task features; scored on every result for this kind of Work.`,
	};
}
